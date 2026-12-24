// MaestroDCapture: maestro-d's screen-capture helper for physical iPhones
// and iPads connected over USB (pkg/capture/quicktime builds, signs and
// launches it; see docs/daemon/streaming.md).
//
// It turns on CoreMediaIO's kCMIOHardwarePropertyAllowScreenCaptureDevices
// (the QuickTime screen-capture channel), reports the capture devices that
// appear, opens the one maestro-d names for a phone as an AVCaptureSession,
// and sends the device's own H.264 samples and LPCM audio, undecoded, over a
// unix socket. Which capture device is which phone's is maestro-d's decision
// (pkg/capture/quicktime/identity.go).
//
// Usage: MaestroDCapture --socket <path> --protocol 2 [--permission status|request]
//
// With --permission the helper only reports, or asks for, its Camera
// permission: after its hello it sends {"state":"permission","camera":
// "authorized"|"not-determined"|"denied"|"restricted"} and exits. In
// request mode, while macOS has not decided, it first sends
// {"state":"waiting-permission"} and asks (macOS shows its prompt). It never
// switches the screen-capture devices on and never opens a device, so the
// USB iPhones on the Mac are not re-enumerated.
//
// Protocol 2. The first connection is the control connection: the helper
// sends hello{protocol, pid, version}, then Camera statuses, and ready once
// capture mode is on. After ready, maestro-d writes JSON lines:
//   {"op":"watch"}, {"op":"unwatch"}  start and stop reporting the capture
//     devices: {"state":"devices","devices":[{"id","name"}]}, the whole
//     list, at once and then at each change
//   {"op":"open","udid","id"}  open the capture device with that uniqueID
//   {"op":"close","udid"}      stop that phone's session; answered with
//     {"state":"closed","udid"} once it has stopped, or at once without one
// Each open gets a connection of its own: hello{udid}, statuses
// (device-found, capturing, unavailable{reason}), then media. When the open
// fails, the device is lost or that connection ends, the helper sends no more
// media and closes the connection, but only close (or the helper's exit)
// stops the session: stopping one can drop other phones off USB, so
// maestro-d chooses when.
// Every frame is a 16-byte little-endian header (type u8, flags u8,
// reserved u16, pts_us i64, len u32) and its payload:
//   1 status       JSON
//   2 video config u32 width, u32 height, avcC atom
//   3 video sample AVCC sample as delivered; flags bit 0 = sync
//   4 audio config u32 sampleRate, u16 channels, u16 bits, u32 asbd flags
//   5 audio sample interleaved PCM
// The helper exits when the control connection closes, or on SIGTERM.

import AVFoundation
import CoreMedia
import CoreMediaIO
import Foundation

let helperVersion = "2"
let protocolVersion = 2

// MARK: - Socket connection

final class Conn {
  let fd: Int32
  private let lock = NSLock()
  private var isClosed = false

  init?(path: String) {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    if fd < 0 { return nil }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    let capacity = MemoryLayout.size(ofValue: addr.sun_path)
    if bytes.count >= capacity {
      Darwin.close(fd)
      return nil
    }
    withUnsafeMutableBytes(of: &addr.sun_path) { buf in
      for (i, b) in bytes.enumerated() { buf[i] = b }
      buf[bytes.count] = 0
    }
    addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    let rc = withUnsafePointer(to: &addr) { p in
      p.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    if rc != 0 {
      Darwin.close(fd)
      return nil
    }
    var one: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    self.fd = fd
  }

  /// Writes one frame; false once the connection is gone.
  @discardableResult
  func send(type: UInt8, flags: UInt8 = 0, pts: Int64 = 0, payload: Data) -> Bool {
    var header = Data(count: 16)
    header[0] = type
    header[1] = flags
    withUnsafeBytes(of: pts.littleEndian) { header.replaceSubrange(4..<12, with: $0) }
    withUnsafeBytes(of: UInt32(payload.count).littleEndian) { header.replaceSubrange(12..<16, with: $0) }
    lock.lock()
    defer { lock.unlock() }
    if isClosed { return false }
    return writeAll(header) && writeAll(payload)
  }

  @discardableResult
  func status(_ fields: [String: Any]) -> Bool {
    guard let json = try? JSONSerialization.data(withJSONObject: fields) else { return false }
    return send(type: 1, payload: json)
  }

  private func writeAll(_ d: Data) -> Bool {
    if d.isEmpty { return true }
    return d.withUnsafeBytes { (buf: UnsafeRawBufferPointer) -> Bool in
      var off = 0
      while off < buf.count {
        let n = write(fd, buf.baseAddress!.advanced(by: off), buf.count - off)
        if n < 0 {
          if errno == EINTR { continue }
          return false
        }
        off += n
      }
      return true
    }
  }

  func close() {
    lock.lock()
    defer { lock.unlock() }
    if isClosed { return }
    isClosed = true
    shutdown(fd, SHUT_RDWR)
    Darwin.close(fd)
  }
}

// MARK: - Arguments

var socketPath = ""
var requestedProtocol = 0
var permissionMode = ""
do {
  var it = CommandLine.arguments.dropFirst().makeIterator()
  while let arg = it.next() {
    switch arg {
    case "--socket": socketPath = it.next() ?? ""
    case "--protocol": requestedProtocol = Int(it.next() ?? "") ?? 0
    case "--permission": permissionMode = it.next() ?? "-"
    default: break
    }
  }
}
if socketPath.isEmpty || requestedProtocol != protocolVersion || !["", "status", "request"].contains(permissionMode) {
  FileHandle.standardError.write("usage: MaestroDCapture --socket <path> --protocol \(protocolVersion) [--permission status|request]\n".data(using: .utf8)!)
  exit(2)
}

signal(SIGPIPE, SIG_IGN)
signal(SIGTERM, SIG_IGN)
let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
termSource.setEventHandler { exit(0) }
termSource.resume()

guard let control = Conn(path: socketPath) else {
  FileHandle.standardError.write("MaestroDCapture: cannot connect to \(socketPath)\n".data(using: .utf8)!)
  exit(3)
}
control.status(["state": "hello", "protocol": protocolVersion, "pid": Int(getpid()), "version": helperVersion])

// MARK: - Permission mode

func cameraState(_ s: AVAuthorizationStatus) -> String {
  switch s {
  case .authorized: return "authorized"
  case .notDetermined: return "not-determined"
  case .restricted: return "restricted"
  default: return "denied"
  }
}

if !permissionMode.isEmpty {
  // maestro-d closing the connection (its wait is over) ends the helper,
  // and with it any prompt it raised.
  Thread {
    var b = [UInt8](repeating: 0, count: 256)
    while read(control.fd, &b, b.count) > 0 {}
    exit(0)
  }.start()
  let current = AVCaptureDevice.authorizationStatus(for: .video)
  if permissionMode == "request" && current == .notDetermined {
    control.status(["state": "waiting-permission"])
    AVCaptureDevice.requestAccess(for: .video) { _ in
      control.status(["state": "permission", "camera": cameraState(AVCaptureDevice.authorizationStatus(for: .video))])
      control.close()
      exit(0)
    }
    RunLoop.main.run()
  }
  control.status(["state": "permission", "camera": cameraState(current)])
  control.close()
  exit(0)
}

// MARK: - Device capture

func iOSCaptureDevices() -> [AVCaptureDevice] {
  let types: [AVCaptureDevice.DeviceType]
  if #available(macOS 14.0, *) {
    types = [.external]
  } else {
    types = [.externalUnknown]
  }
  return AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: .muxed, position: .unspecified)
    .devices.filter { $0.modelID == "iOS Device" }
}

/// Reports the capture devices to maestro-d while it watches them.
final class DeviceWatch {
  private let queue = DispatchQueue(label: "app.edge.maestro-d.capture.watch")
  private var timer: DispatchSourceTimer?
  private var sent: [[String: String]]?
  private let send: ([[String: String]]) -> Void

  init(send: @escaping ([[String: String]]) -> Void) { self.send = send }

  func start() {
    queue.async {
      if self.timer != nil { return }
      self.sent = nil
      let t = DispatchSource.makeTimerSource(queue: self.queue)
      t.schedule(deadline: .now(), repeating: .milliseconds(100))
      t.setEventHandler { [weak self] in self?.report() }
      self.timer = t
      t.resume()
    }
  }

  func stop() {
    queue.async {
      self.timer?.cancel()
      self.timer = nil
    }
  }

  /// Sends the list when it changed. It is sorted: AVFoundation's order is
  /// not a change.
  private func report() {
    let list = iOSCaptureDevices().map { ["id": $0.uniqueID, "name": $0.localizedName] }
      .sorted { ($0["id"] ?? "") < ($1["id"] ?? "") }
    if list == sent { return }
    sent = list
    send(list)
  }
}

/// The avcC atom of an H.264 format description: from its sample
/// description extension atoms, else built from its parameter sets.
func avcCAtom(_ fd: CMFormatDescription) -> Data? {
  if let atoms = CMFormatDescriptionGetExtension(fd, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms) as? [String: Any],
     let avcC = atoms["avcC"] as? Data {
    return avcC
  }
  var count = 0
  var nalLength: Int32 = 0
  guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fd, parameterSetIndex: 0, parameterSetPointerOut: nil,
          parameterSetSizeOut: nil, parameterSetCountOut: &count, nalUnitHeaderLengthOut: &nalLength) == noErr else { return nil }
  var sps: [Data] = [], pps: [Data] = []
  for i in 0..<count {
    var p: UnsafePointer<UInt8>?
    var n = 0
    guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fd, parameterSetIndex: i, parameterSetPointerOut: &p,
            parameterSetSizeOut: &n, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr, let p, n > 0 else { return nil }
    let nal = Data(bytes: p, count: n)
    switch nal[0] & 0x1f {
    case 7: sps.append(nal)
    case 8: pps.append(nal)
    default: break
    }
  }
  guard let first = sps.first, first.count >= 4, !pps.isEmpty else { return nil }
  var out = Data([1, first[1], first[2], first[3], 0xfc | UInt8(max(nalLength, 1) - 1), 0xe0 | UInt8(sps.count)])
  for s in sps {
    out.append(contentsOf: [UInt8(s.count >> 8), UInt8(s.count & 0xff)])
    out.append(s)
  }
  out.append(UInt8(pps.count))
  for s in pps {
    out.append(contentsOf: [UInt8(s.count >> 8), UInt8(s.count & 0xff)])
    out.append(s)
  }
  return out
}

func blockBytes(_ sb: CMSampleBuffer) -> Data? {
  guard let bb = CMSampleBufferGetDataBuffer(sb) else { return nil }
  let len = CMBlockBufferGetDataLength(bb)
  if len == 0 { return Data() }
  var d = Data(count: len)
  let st = d.withUnsafeMutableBytes { CMBlockBufferCopyDataBytes(bb, atOffset: 0, dataLength: len, destination: $0.baseAddress!) }
  return st == kCMBlockBufferNoErr ? d : nil
}

func microseconds(_ t: CMTime) -> Int64 {
  if !t.isValid { return 0 }
  return CMTimeConvertScale(t, timescale: 1_000_000, method: .default).value
}

func appendLE<T: FixedWidthInteger>(_ d: inout Data, _ v: T) {
  withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) }
}

/// Opened devices, by UDID, until maestro-d closes them; touched on the main
/// queue only.
var devices: [String: DeviceCapture] = [:]

final class DeviceCapture: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, AVCaptureAudioDataOutputSampleBufferDelegate {
  let udid: String
  let id: String
  let conn: Conn
  let queue = DispatchQueue(label: "app.edge.maestro-d.capture.device")
  private let stateLock = NSLock()
  private var muted = false
  private var session: AVCaptureSession?
  private var observers: [NSObjectProtocol] = []
  private var videoFormat: CMFormatDescription?
  private var audioFormat: CMFormatDescription?
  private var sentCapturing = false

  init?(udid: String, id: String) {
    guard let conn = Conn(path: socketPath) else { return nil }
    self.udid = udid
    self.id = id
    self.conn = conn
    super.init()
  }

  /// Nothing more is sent to maestro-d.
  var isMuted: Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return muted
  }

  func start() {
    conn.status(["state": "hello", "udid": udid])
    // maestro-d closing this connection ends the media, not the session.
    let fd = conn.fd
    Thread { [weak self] in
      var b = [UInt8](repeating: 0, count: 256)
      while read(fd, &b, b.count) > 0 {}
      self?.mute()
    }.start()
    queue.async { self.begin() }
  }

  /// Opens the capture device maestro-d chose, on the device's queue.
  private func begin() {
    if isMuted { return }
    guard let device = iOSCaptureDevices().first(where: { $0.uniqueID == id }) else {
      fail("no-capture-device", "capture device \(id) is no longer listed")
      return
    }
    conn.status(["state": "device-found", "udid": udid,
                 "message": "\(device.localizedName), capture device \(id)"])
    let s = AVCaptureSession()
    guard let input = try? AVCaptureDeviceInput(device: device), s.canAddInput(input) else {
      fail("helper-failed", "cannot open the capture device of \(udid)")
      return
    }
    s.addInput(input)
    let video = AVCaptureVideoDataOutput()
    video.videoSettings = [:]  // the device's own samples, never decoded
    video.alwaysDiscardsLateVideoFrames = false
    video.setSampleBufferDelegate(self, queue: queue)
    guard s.canAddOutput(video) else {
      fail("helper-failed", "cannot add a video output for \(udid)")
      return
    }
    s.addOutput(video)
    let audio = AVCaptureAudioDataOutput()
    audio.setSampleBufferDelegate(self, queue: queue)
    if s.canAddOutput(audio) { s.addOutput(audio) }
    let center = NotificationCenter.default
    observers.append(center.addObserver(forName: AVCaptureDevice.wasDisconnectedNotification, object: device, queue: nil) { [weak self] _ in
      self?.mute()
    })
    observers.append(center.addObserver(forName: AVCaptureSession.runtimeErrorNotification, object: s, queue: nil) { [weak self] _ in
      self?.mute()
    })
    session = s
    s.startRunning()
  }

  private func fail(_ reason: String, _ message: String) {
    conn.status(["state": "unavailable", "udid": udid, "reason": reason, "message": message])
    mute()
  }

  func captureOutput(_ output: AVCaptureOutput, didOutput sb: CMSampleBuffer, from connection: AVCaptureConnection) {
    if isMuted { return }
    guard let fd = CMSampleBufferGetFormatDescription(sb) else { return }
    let pts = microseconds(CMSampleBufferGetPresentationTimeStamp(sb))
    let ok = output is AVCaptureAudioDataOutput ? sendAudio(sb, fd, pts) : sendVideo(sb, fd, pts)
    if !ok { mute() }
  }

  private func sendVideo(_ sb: CMSampleBuffer, _ fd: CMFormatDescription, _ pts: Int64) -> Bool {
    if CMSampleBufferGetImageBuffer(sb) != nil { return true }  // a decoded frame: not expected, skipped
    if videoFormat == nil || !CMFormatDescriptionEqual(videoFormat!, otherFormatDescription: fd) {
      guard let avcC = avcCAtom(fd) else {
        fail("helper-failed", "the device's video is not H.264")
        return true
      }
      let dims = CMVideoFormatDescriptionGetDimensions(fd)
      var p = Data()
      appendLE(&p, UInt32(dims.width))
      appendLE(&p, UInt32(dims.height))
      p.append(avcC)
      if !conn.send(type: 2, pts: pts, payload: p) { return false }
      videoFormat = fd
    }
    if !sentCapturing {
      sentCapturing = true
      if !conn.status(["state": "capturing", "udid": udid]) { return false }
    }
    guard let data = blockBytes(sb) else { return true }
    let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[CFString: Any]]
    let notSync = (atts?.first?[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false
    return conn.send(type: 3, flags: notSync ? 0 : 1, pts: pts, payload: data)
  }

  private func sendAudio(_ sb: CMSampleBuffer, _ fd: CMFormatDescription, _ pts: Int64) -> Bool {
    guard let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fd)?.pointee,
          asbd.mFormatID == kAudioFormatLinearPCM else { return true }
    if audioFormat == nil || !CMFormatDescriptionEqual(audioFormat!, otherFormatDescription: fd) {
      var p = Data()
      appendLE(&p, UInt32(asbd.mSampleRate))
      appendLE(&p, UInt16(asbd.mChannelsPerFrame))
      appendLE(&p, UInt16(asbd.mBitsPerChannel))
      appendLE(&p, UInt32(asbd.mFormatFlags))
      if !conn.send(type: 4, pts: pts, payload: p) { return false }
      audioFormat = fd
    }
    guard let data = blockBytes(sb), !data.isEmpty else { return true }
    return conn.send(type: 5, pts: pts, payload: data)
  }

  /// Sends nothing more and closes the device's connection; maestro-d sees
  /// the connection end. The session keeps running until close.
  func mute() {
    stateLock.lock()
    if muted {
      stateLock.unlock()
      return
    }
    muted = true
    stateLock.unlock()
    queue.async { self.conn.close() }
  }

  /// Stops the session, then calls done.
  func close(_ done: @escaping () -> Void) {
    mute()
    queue.async {
      for o in self.observers { NotificationCenter.default.removeObserver(o) }
      self.observers.removeAll()
      self.session?.stopRunning()
      self.session = nil
      done()
    }
  }
}

// MARK: - Control

let watch = DeviceWatch { control.status(["state": "devices", "devices": $0]) }

func handle(op: String, udid: String, id: String) {
  switch op {
  case "watch":
    watch.start()
  case "unwatch":
    watch.stop()
  case "open":
    // maestro-d closes a phone's last session before it opens another.
    guard devices[udid] == nil, let d = DeviceCapture(udid: udid, id: id) else { return }
    devices[udid] = d
    d.start()
  case "close":
    let closed = { _ = control.status(["state": "closed", "udid": udid]) }
    if let d = devices.removeValue(forKey: udid) {
      d.close(closed)
    } else {
      closed()
    }
  default:
    break
  }
}

/// Camera access is granted: switch the screen-capture devices on, once.
func becomeReady() {
  var prop = CMIOObjectPropertyAddress(
    mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
    mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
    mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
  var allow: UInt32 = 1
  let st = CMIOObjectSetPropertyData(CMIOObjectID(kCMIOObjectSystemObject), &prop, 0, nil,
                                     UInt32(MemoryLayout<UInt32>.size), &allow)
  if st != 0 {
    control.status(["state": "unavailable", "reason": "helper-failed",
                    "message": "kCMIOHardwarePropertyAllowScreenCaptureDevices: status \(st)"])
    exit(1)
  }
  control.status(["state": "ready"])
}

func denied() {
  control.status(["state": "unavailable", "reason": "camera-permission",
                  "message": "macOS denied maestro-d capture access to the camera; allow it in System Settings > Privacy & Security > Camera"])
  exit(0)
}

Thread {
  var buf = Data()
  var chunk = [UInt8](repeating: 0, count: 4096)
  while true {
    let n = read(control.fd, &chunk, chunk.count)
    if n <= 0 { exit(0) }  // maestro-d is gone
    buf.append(contentsOf: chunk[0..<n])
    while let nl = buf.firstIndex(of: 0x0a) {
      let line = buf.subdata(in: buf.startIndex..<nl)
      buf.removeSubrange(buf.startIndex...nl)
      guard let obj = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
            let op = obj["op"] as? String else { continue }
      let udid = obj["udid"] as? String ?? ""
      let id = obj["id"] as? String ?? ""
      DispatchQueue.main.async { handle(op: op, udid: udid, id: id) }
    }
  }
}.start()

switch AVCaptureDevice.authorizationStatus(for: .video) {
case .authorized:
  becomeReady()
case .notDetermined:
  control.status(["state": "waiting-permission"])
  AVCaptureDevice.requestAccess(for: .video) { granted in
    DispatchQueue.main.async { granted ? becomeReady() : denied() }
  }
default:
  denied()
}

RunLoop.main.run()
