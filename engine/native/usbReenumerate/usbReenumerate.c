// mason-usb-reenumerate: re-enumerates one USB device, by serial, so it
// leaves the bus and attaches again. Mason's engine runs it (pkg/hubd,
// usb_reenumerate.go) on an iPhone whose preparation keeps failing because
// Xcode cannot find its destination while usbmux still lists it.
//
//   mason-usb-reenumerate <usb-serial>
//
// The serial is the iPhone's UDID without hyphens. The program finds the
// IOKit service whose "USB Serial Number" equals it (IOUSBHostDevice, then
// IOUSBDevice), opens the device, falling back to a seize when a plain open
// fails, and asks it to re-enumerate. Either open affects only this one
// device. It prints each IOKit call's return code on stdout, each failure's
// on stderr, and exits:
//
//   0  re-enumerated after a plain open
//   3  re-enumerated after a seize (the plain open failed)
//   2  usage: not exactly one argument
//   4  no USB device with that serial
//   5  the plugin or the device interface could not be created
//   6  both the plain open and the seize failed
//   7  USBDeviceReEnumerate failed
//
// kIOMainPortDefault makes macOS 12 the minimum.

#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOCFPlugIn.h>
#include <IOKit/IOKitLib.h>
#include <IOKit/usb/IOUSBLib.h>
#include <stdio.h>
#include <string.h>

enum {
  exitOpened = 0,
  exitUsage = 2,
  exitSeized = 3,
  exitNoDevice = 4,
  exitInterface = 5,
  exitOpen = 6,
  exitReEnumerate = 7,
};

// serialEquals reports whether service's USB Serial Number is want.
static int serialEquals(io_service_t service, const char *want) {
  CFTypeRef prop = IORegistryEntryCreateCFProperty(
      service, CFSTR("USB Serial Number"), kCFAllocatorDefault, 0);
  if (prop == NULL) return 0;
  char buf[128];
  int ok = 0;
  buf[0] = 0;
  if (CFGetTypeID(prop) == CFStringGetTypeID() &&
      CFStringGetCString((CFStringRef)prop, buf, sizeof buf,
                         kCFStringEncodingUTF8)) {
    ok = strcmp(buf, want) == 0;
  }
  CFRelease(prop);
  return ok;
}

// findSerial returns the first service of className whose serial is want,
// retained, or IO_OBJECT_NULL.
static io_service_t findSerial(const char *className, const char *want) {
  CFMutableDictionaryRef match = IOServiceMatching(className);
  if (match == NULL) return IO_OBJECT_NULL;
  io_iterator_t iter = IO_OBJECT_NULL;
  // IOServiceGetMatchingServices consumes match.
  if (IOServiceGetMatchingServices(kIOMainPortDefault, match, &iter) !=
      KERN_SUCCESS)
    return IO_OBJECT_NULL;
  io_service_t found = IO_OBJECT_NULL;
  io_service_t service;
  while ((service = IOIteratorNext(iter)) != IO_OBJECT_NULL) {
    if (found == IO_OBJECT_NULL && serialEquals(service, want)) {
      found = service;
    } else {
      IOObjectRelease(service);
    }
  }
  IOObjectRelease(iter);
  return found;
}

int main(int argc, char **argv) {
  if (argc != 2) {
    fprintf(stderr, "usage: mason-usb-reenumerate <usb-serial>\n");
    return exitUsage;
  }
  const char *want = argv[1];
  io_service_t service = findSerial("IOUSBHostDevice", want);
  if (service == IO_OBJECT_NULL) service = findSerial("IOUSBDevice", want);
  if (service == IO_OBJECT_NULL) {
    fprintf(stderr, "no USB device with serial %s\n", want);
    return exitNoDevice;
  }

  IOCFPlugInInterface **plugin = NULL;
  SInt32 score = 0;
  kern_return_t kr = IOCreatePlugInInterfaceForService(
      service, kIOUSBDeviceUserClientTypeID, kIOCFPlugInInterfaceID, &plugin,
      &score);
  IOObjectRelease(service);
  if (kr != KERN_SUCCESS || plugin == NULL) {
    fprintf(stderr, "IOCreatePlugInInterfaceForService: 0x%x\n", kr);
    return exitInterface;
  }

  // The 942 interface: kIOUSBDeviceInterfaceID is the version 100 one,
  // which has neither USBDeviceOpenSeize (182) nor USBDeviceReEnumerate
  // (187).
  IOUSBDeviceInterface942 **device = NULL;
  HRESULT hr = (*plugin)->QueryInterface(
      plugin, CFUUIDGetUUIDBytes(kIOUSBDeviceInterfaceID942),
      (LPVOID *)&device);
  IODestroyPlugInInterface(plugin);
  if (hr != 0 || device == NULL) {
    fprintf(stderr, "QueryInterface: 0x%x\n", (unsigned)hr);
    return exitInterface;
  }

  int opened = exitOpened;
  IOReturn result = (*device)->USBDeviceOpen(device);
  printf("USBDeviceOpen: 0x%x\n", result);
  if (result != kIOReturnSuccess) {
    IOReturn plain = result;
    result = (*device)->USBDeviceOpenSeize(device);
    printf("USBDeviceOpenSeize: 0x%x\n", result);
    if (result != kIOReturnSuccess) {
      fprintf(stderr, "USBDeviceOpen: 0x%x, USBDeviceOpenSeize: 0x%x\n", plain,
              result);
      (*device)->Release(device);
      return exitOpen;
    }
    opened = exitSeized;
  }

  result = (*device)->USBDeviceReEnumerate(device, 0);
  printf("USBDeviceReEnumerate: 0x%x\n", result);
  (*device)->USBDeviceClose(device);
  (*device)->Release(device);
  if (result != kIOReturnSuccess) {
    fprintf(stderr, "USBDeviceReEnumerate: 0x%x\n", result);
    return exitReEnumerate;
  }
  printf("re-enumerated %s after a %s\n", want,
         opened == exitSeized ? "seize" : "plain open");
  return opened;
}
