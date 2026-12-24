// maestro-d: what is on screen in a web page, for the driver's hierarchy
// (webtree.go evaluates this function in the page). It gives what Chrome's
// accessibility tree gave UiAutomator until Chrome 158: a control, a heading,
// a label and a block of inline text are one element each, with their whole
// text, and an element with an id or a name of its own is always one.
//
// It only reads. Boxes are CSS pixels of the top page's layout viewport,
// clipped to what is visible. The walk ends at the limits it is given and
// then returns what it has, marked partial.
limits => {
  const began = performance.now()
  const elements = []
  const stop = {}
  let partial = false
  let failure
  let visited = 0
  let characters = 0

  const tick = () => {
    if (++visited % 200 === 0 && performance.now() - began > limits.ms) throw stop
  }
  /**
   * What the page's own scripts make throw is left out, and the rest is read.
   * The walk's own end, or a document nested too deep for it, goes on up.
   */
  const leaveOut = error => {
    if (error === stop || error instanceof RangeError) throw error
    partial = true
    failure ??= String(error)
  }

  // --- Boxes -------------------------------------------------------------

  const some = box => box != null && box.r > box.l && box.b > box.t
  const meet = (a, b) => ({
    l: Math.max(a.l, b.l),
    t: Math.max(a.t, b.t),
    r: Math.min(a.r, b.r),
    b: Math.min(a.b, b.b)
  })
  /** Makes box hold other too. */
  const join = (box, other) => {
    box.l = Math.min(box.l, other.l)
    box.t = Math.min(box.t, other.t)
    box.r = Math.max(box.r, other.r)
    box.b = Math.max(box.b, other.b)
  }
  const area = box => (some(box) ? (box.r - box.l) * (box.b - box.t) : 0)
  /** A frame's rectangle, in the top page's coordinates. */
  const place = (rect, at) => ({
    l: at.x + rect.left * at.sx,
    t: at.y + rect.top * at.sy,
    r: at.x + rect.right * at.sx,
    b: at.y + rect.bottom * at.sy
  })
  const endless = { l: -Infinity, t: -Infinity, r: Infinity, b: Infinity }
  /**
   * The part of box that clip leaves. With it goes the whole that scrolling
   * can show, for emit to tell what is cut off: not what is cropped for good.
   */
  const part = (box, clip) => ({ ...meet(box, clip), whole: meet(box, clip.crop), clip })
  /**
   * How much of an element is out of sight past its left, top, right and
   * bottom edges, in percent, or null when nothing is. An element larger than
   * what it scrolls in (the clip's w and h) is all there when it fills that.
   */
  const cutOf = ({ whole, clip, ...box }) => {
    const share = (length, room, shown) => {
      const most = Math.min(length, room)
      return most - shown < 1 ? 0 : Math.max(1, Math.round((100 * (most - shown)) / most))
    }
    const x = share(whole.r - whole.l, clip.w, box.r - box.l)
    const y = share(whole.b - whole.t, clip.h, box.b - box.t)
    const cut = [box.l > whole.l ? x : 0, box.t > whole.t ? y : 0, box.r < whole.r ? x : 0, box.b < whole.b ? y : 0]
    return cut.some(Boolean) ? cut : null
  }
  const boxOf = (el, at) => place(el.getBoundingClientRect(), at)
  const largest = boxes => boxes.reduce((best, box) => (area(box) > area(best) ? box : best), null)
  /** The box in el's border that its content scrolls in, or a frame's page fills. */
  const paddingBox = (el, box, inset = 0) => {
    if (!el.offsetWidth || !el.offsetHeight) return box
    const sx = (box.r - box.l) / el.offsetWidth
    const sy = (box.b - box.t) / el.offsetHeight
    const l = box.l + (el.clientLeft + inset) * sx
    const t = box.t + (el.clientTop + inset) * sy
    return { l, t, r: l + el.clientWidth * sx, b: t + el.clientHeight * sy }
  }

  // --- What an element is ------------------------------------------------

  // Nothing in these is drawn as text.
  const undrawn = new Set(
    ('script style template noscript head link meta title desc metadata defs symbol ' +
      'clipPath mask pattern marker linearGradient radialGradient filter datalist').split(' ')
  )
  // What is in these is shown only where the element itself is not supported.
  const replaced = new Set('canvas video audio object embed meter progress img input textarea iframe frame'.split(' '))
  const roles = new Set(
    ('button link checkbox radio switch tab menuitem menuitemcheckbox menuitemradio option ' +
      'textbox searchbox combobox slider spinbutton treeitem').split(' ')
  )
  const roleOf = el => (el.getAttribute('role') ?? '').trim().split(/\s+/)[0].toLowerCase()
  const isFrame = tag => tag === 'iframe' || tag === 'frame'
  const isHost = el => {
    const editable = el.getAttribute('contenteditable')
    return editable != null && editable.toLowerCase() !== 'false' && el.isContentEditable === true
  }
  const isListbox = el => el.multiple || el.size > 1

  /** An element that is a control: a link, a button, a field, or one with such a role. */
  const isControl = el => {
    switch (el.localName) {
      case 'a':
      case 'area':
        if (el.hasAttribute('href') || el.hasAttribute('xlink:href')) return true
        break
      case 'button':
      case 'select':
      case 'textarea':
        return true
      case 'option':
        return true
      case 'input':
        return el.type !== 'hidden'
      case 'summary':
        if (el.parentElement?.localName === 'details') return true
        break
    }
    return roles.has(roleOf(el)) || isHost(el)
  }
  /** A control whose text is a value the user can change. */
  const isField = el =>
    ['input', 'textarea', 'select'].includes(el.localName) || isHost(el) || ['textbox', 'searchbox'].includes(roleOf(el))
  const isHeading = el => /^h[1-6]$/.test(el.localName) || roleOf(el) === 'heading'
  const isTitled = el => isHeading(el) || el.localName === 'label'
  const isHidden = el => el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')

  // A form's fields hide its properties of the same name (name="childNodes").
  const childNodes = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes').get
  /** The nodes drawn inside el: a shadow root's, a slot's, else its own. */
  const nodesOf = el => {
    const tag = el.localName
    if (replaced.has(tag)) return []
    if (tag === 'select') return isListbox(el) ? childNodes.call(el) : []
    if (el.shadowRoot != null) return el.shadowRoot.childNodes
    if (tag === 'slot') {
      const assigned = el.assignedNodes({ flatten: true })
      if (assigned.length > 0) return assigned
    }
    if (tag === 'details' && !el.open) return [...el.children].filter(c => c.localName === 'summary').slice(0, 1)
    return childNodes.call(el)
  }

  const isInline = style => /^(inline|ruby|contents)/.test(style.display)
  const isShown = style => style.visibility === 'visible'
  // The part of each document that is in view, in the document's own pixels.
  const sights = new Map()
  /**
   * Chrome neither styles nor lays out what is in such an element until it is
   * asked about it: one that hides its content, or that leaves it to Chrome
   * and is out of view.
   */
  const isSkipped = (style, el) => {
    if (style.contentVisibility !== 'auto' || ['inline', 'contents'].includes(style.display)) return style.contentVisibility === 'hidden'
    const { left: l, top: t, right: r, bottom: b } = el.getBoundingClientRect()
    return !some(meet({ l, t, r, b }, sights.get(el.ownerDocument)))
  }
  const isPainted = style => style.contentVisibility === 'auto' || /paint|content|strict/.test(style.contain)

  // --- Text and names ----------------------------------------------------

  const tidy = text => text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim()
  const cut = text => {
    if (text.length <= limits.text) return text
    partial = true
    return text.slice(0, limits.text)
  }
  const bullets = length => '•'.repeat(Math.min(length, limits.text))
  const isMasked = style => !['none', '', undefined].includes(style.webkitTextSecurity)

  /** A text node's text as it is drawn. */
  const textIn = (node, style) => {
    let text = node.data
    if (text.length > 2 * limits.text) {
      partial = true
      text = text.slice(0, 2 * limits.text)
    }
    if (!/\S/.test(text)) return ' '
    if (!/^(pre|break-spaces)/.test(style.whiteSpace)) text = text.replace(/\n/g, ' ')
    if (isMasked(style)) return bullets(text.trim().length)
    switch (style.textTransform) {
      case 'uppercase':
        return text.toUpperCase()
      case 'lowercase':
        return text.toLowerCase()
      case 'capitalize':
        return text.replace(/(^|[\s(\["'-])(\p{L})/gu, (_, before, letter) => before + letter.toUpperCase())
    }
    return text
  }

  /** The text of an SVG's own <title>. */
  const drawingTitle = el => {
    if (el.localName !== 'svg') return null
    for (const child of el.children) if (child.localName === 'title') return child.textContent
    return null
  }
  const firstName = names => {
    for (const name of names) if (name != null && /\S/.test(name)) return tidy(name.replace(/\n/g, ' '))
    return ''
  }

  const labelMemo = new Map()
  /** What an element says when it is named as another one's label. */
  const labelText = el => {
    let text = labelMemo.get(el)
    if (text == null) {
      const g = gathering('label')
      if (!isField(el)) gather(nodesOf(el), null, g, getComputedStyle(el))
      text = firstName([el.getAttribute('aria-label'), g.parts.map(p => p.text).join(''), el.getAttribute('alt'), el.getAttribute('title')])
      labelMemo.set(el, text)
    }
    return text
  }
  /**
   * The name aria-labelledby gives a control or an image. A region is mostly
   * labelled by the heading in it, which is an element of its own already.
   */
  const labelledBy = el => {
    const ids = el.getAttribute('aria-labelledby')
    if (!ids || !(isControl(el) || ['img', 'svg'].includes(el.localName) || roleOf(el) === 'img')) return null
    const root = el.getRootNode()
    return ids.trim().split(/\s+/).map(id => root.getElementById?.(id)).map(label => (label == null ? '' : labelText(label))).join(' ')
  }

  /** An element's own name; one that is empty is none. */
  const nameOf = el => {
    const alt = ['img', 'area', 'input'].includes(el.localName) ? el.getAttribute('alt') : null
    return firstName([labelledBy(el), el.getAttribute('aria-label'), alt, drawingTitle(el), el.getAttribute('title')])
  }

  const valueOf = (el, style) => {
    if (el.localName === 'select') return [...el.selectedOptions].map(o => tidy(o.label)).join(', ')
    if (el.localName === 'input') {
      switch (el.type) {
        case 'checkbox':
        case 'radio':
        case 'image':
          return ''
        case 'password':
          return bullets(el.value.length)
        case 'submit':
          return el.value || 'Submit'
        case 'reset':
          return el.value || 'Reset'
        case 'file':
          return [...el.files].map(f => f.name).join(', ')
      }
    }
    return isMasked(style) ? bullets(el.value.length) : el.value
  }

  /** What a heading, a label, a control or a block has gathered so far. */
  const gathering = kind => ({ kind, parts: [], size: 0, muted: 0 })
  const add = (g, part) => {
    if (g.size > 2 * limits.text) {
      partial = true
      return
    }
    g.size += part.text.length
    g.parts.push(part)
  }
  /**
   * The text and the name of what was gathered. Text that is all inside
   * controls is theirs, not the outer element's. There is a name only when a
   * named element is inside, in place of that element's text.
   */
  const gathered = g => {
    const outside = g.parts.some(p => !p.control && /\S/.test(p.text))
    const named = g.parts.some(p => p.named)
    return {
      text: outside ? tidy(g.parts.map(p => p.text).join('')) : '',
      name: named ? tidy(g.parts.map(p => (p.control && !outside ? ' ' : p.name)).join('')) : ''
    }
  }

  // --- Elements ----------------------------------------------------------

  const active = new Set()
  for (let el = document.activeElement; el != null; ) {
    // A page's body is its active element while nothing has the focus.
    if (el.localName !== 'body' || isHost(el)) active.add(el)
    let inner = el.shadowRoot?.activeElement
    if (inner == null && isFrame(el.localName)) {
      try {
        inner = el.contentDocument?.activeElement
      } catch {}
    }
    el = inner
  }

  const classOf = el => {
    const tag = el.localName
    const role = roleOf(el)
    if (tag === 'textarea' || isHost(el) || role === 'textbox' || role === 'searchbox') return 'android.widget.EditText'
    if (role === 'checkbox') return 'android.widget.CheckBox'
    if (role === 'radio') return 'android.widget.RadioButton'
    if (role === 'switch') return 'android.widget.Switch'
    if (tag === 'select' || role === 'combobox') return 'android.widget.Spinner'
    if (role === 'slider') return 'android.widget.SeekBar'
    if (tag === 'button' || tag === 'summary' || role === 'button') return 'android.widget.Button'
    if (tag === 'img' || role === 'img') return 'android.widget.Image'
    if (isFrame(tag)) return 'android.webkit.WebView'
    if (tag !== 'input') return isTitled(el) ? 'android.widget.TextView' : 'android.view.View'
    switch (el.type) {
      case 'checkbox':
        return 'android.widget.CheckBox'
      case 'radio':
        return 'android.widget.RadioButton'
      case 'range':
        return 'android.widget.SeekBar'
      case 'button':
      case 'submit':
      case 'reset':
      case 'image':
      case 'file':
      case 'color':
        return 'android.widget.Button'
    }
    return 'android.widget.EditText'
  }

  /** Adds an element. el is null for a run of text that has none of its own. */
  const emit = (el, box, at, { text = '', name = '', style }) => {
    if (!some(box)) return
    const out = { class: 'android.widget.TextView', box: [box.l, box.t, box.r, box.b] }
    if (at.clicks) out.clickable = true
    const beyond = cutOf(box)
    if (beyond != null) out.cut = beyond
    if (el != null) {
      const id = el.getAttribute('id')
      if (id) out.id = id
      out.class = classOf(el)
      const hint = el.getAttribute('placeholder') ?? el.getAttribute('aria-placeholder')
      if (hint) out.hint = cut(hint)
      if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') out.disabled = true
      if (el.localName === 'input' ? el.checked : el.getAttribute('aria-checked') === 'true') out.checked = true
      if (el.localName === 'option' ? el.selected : el.getAttribute('aria-selected') === 'true') out.selected = true
      if (active.has(el)) out.focused = true
      if (
        (/auto|scroll/.test(style.overflowY) && el.scrollHeight > el.clientHeight) ||
        (/auto|scroll/.test(style.overflowX) && el.scrollWidth > el.clientWidth)
      ) {
        out.scrollable = true
      }
    }
    if (text !== '') out.text = cut(text)
    if (name !== '') out.name = cut(name)
    for (const key of ['text', 'name', 'hint']) {
      if (out[key] == null) continue
      const left = limits.total - characters
      if (out[key].length > left) {
        partial = true
        out[key] = out[key].slice(0, left)
      }
      characters += out[key].length
    }
    if (elements.length === limits.elements) throw stop
    elements.push(out)
  }

  /** The visible part of an element; of an inline one on several lines, its largest line. */
  const visibleBox = (el, style, box, at) => {
    const clip = clipOf(style, at)
    if (style.display === 'inline') {
      const lines = el.getClientRects()
      if (lines.length > 1) return largest([...lines].map(line => part(place(line, at), clip)))
    }
    return part(box, clip)
  }

  const ranges = new Map()
  /** A node's boxes. A text's are asked for by its own ends, which costs no walk over its siblings. */
  const rectsOf = node => {
    if (node.nodeType === 1) return node.getClientRects()
    const page = node.ownerDocument
    if (!ranges.has(page)) ranges.set(page, page.createRange())
    const range = ranges.get(page)
    range.setStart(node, 0)
    range.setEnd(node, node.length)
    return range.getClientRects()
  }

  /**
   * The visible part of a run of nodes: its largest line. Each node is asked
   * for its own boxes, so that no content in it that Chrome skips is laid out.
   */
  const runBox = (nodes, at) => {
    const lines = []
    let count = 0
    const measure = nodes => {
      for (const node of nodes) {
        if (count >= 500) return
        if (node.nodeType !== 1 && node.nodeType !== 3) continue
        tick()
        const rects = rectsOf(node)
        if (rects.length === 0 && node.nodeType === 1 && getComputedStyle(node).display === 'contents') measure(nodesOf(node))
        for (const rect of rects) {
          if (++count > 500) return
          const box = part(place(rect, at), at.clip)
          if (!some(box)) continue
          const line = lines.find(l => Math.min(l.b, box.b) - Math.max(l.t, box.t) > (box.b - box.t) / 2)
          if (line == null) {
            lines.push(box)
          } else {
            join(line, box)
            join(line.whole, box.whole)
          }
        }
      }
    }
    measure(nodes)
    return largest(lines)
  }

  // --- The walk ----------------------------------------------------------
  //
  // `at` is where the walk is: the frame's origin and scale, what is visible
  // of it (view), what an element, an absolutely positioned one and a fixed
  // one are clipped to (clip, abs, fixed), and whether a click there counts.
  // Such a clip has the size (w, h) of what the element scrolls in, which may
  // itself be partly out of view, and what crops the element (crop) inside
  // that, where no scroll brings the rest into view.

  const clipOf = (style, at) =>
    at.clip === at.abs && at.clip === at.fixed
      ? at.clip
      : style.position === 'fixed'
        ? at.fixed
        : style.position === 'absolute'
          ? at.abs
          : at.clip

  /** Where the walk is inside el. box is a function: most elements need none. */
  const inside = (el, style, at, box) => {
    const same = at.clip === at.abs && at.clip === at.fixed
    const isRoot = el.localName === 'html' || el.localName === 'body'
    const boxed = style.display !== 'inline' && style.display !== 'contents' && !isRoot
    const painted = boxed && isPainted(style)
    const clipsX = painted || (boxed && style.overflowX !== 'visible')
    const clipsY = painted || (boxed && style.overflowY !== 'visible')
    if (same && !clipsX && !clipsY) return at
    const outer = clipOf(style, at)
    let clip = outer
    if (clipsX || clipsY) {
      const pad = paddingBox(el, box())
      const scrolls = overflow => overflow === 'auto' || overflow === 'scroll'
      const crop = { ...outer.crop }
      // What a scroller holds can all be scrolled to.
      if (clipsX) Object.assign(crop, scrolls(style.overflowX) ? { l: -Infinity, r: Infinity } : { l: Math.max(crop.l, pad.l), r: Math.min(crop.r, pad.r) })
      if (clipsY) Object.assign(crop, scrolls(style.overflowY) ? { t: -Infinity, b: Infinity } : { t: Math.max(crop.t, pad.t), b: Math.min(crop.b, pad.b) })
      clip = {
        crop,
        ...meet(outer, {
          l: clipsX ? pad.l : -Infinity,
          r: clipsX ? pad.r : Infinity,
          t: clipsY ? pad.t : -Infinity,
          b: clipsY ? pad.b : Infinity
        }),
        w: clipsX ? Math.min(outer.w, pad.r - pad.l) : outer.w,
        h: clipsY ? Math.min(outer.h, pad.b - pad.t) : outer.h
      }
    }
    const holdsFixed =
      painted ||
      /layout/.test(style.contain) ||
      style.transform !== 'none' ||
      style.perspective !== 'none' ||
      style.filter !== 'none' ||
      /transform|perspective|filter/.test(style.willChange)
    const holdsAbsolute = holdsFixed || style.position !== 'static'
    return { ...at, clip, abs: holdsAbsolute ? clip : at.abs, fixed: holdsFixed ? clip : at.fixed }
  }

  const takesClicks = (el, style) =>
    el.localName === 'label' || typeof el.onclick === 'function' || style.cursor === 'pointer' || isControl(el)

  /** Whether el draws nothing but inline content, with no heading, label or frame in it. */
  const inlineMemo = new Map()
  const holdsOnlyInline = el => {
    let answer = inlineMemo.get(el)
    if (answer == null) {
      answer = [...nodesOf(el)].every(isInlineNode)
      inlineMemo.set(el, answer)
    }
    return answer
  }
  const isInlineNode = node => {
    if (node.nodeType !== 1) return true
    tick()
    try {
      if (undrawn.has(node.localName) || isHidden(node)) return true
      if (isTitled(node) || isFrame(node.localName)) return false
      const style = getComputedStyle(node)
      if (style.display === 'none') return true
      if (!isInline(style)) return false
      if (isControl(node)) return true
      // A section out of view is left out where nodes are read one by one.
      if (isSkipped(style, node)) return style.contentVisibility === 'hidden'
      return holdsOnlyInline(node)
    } catch (error) {
      leaveOut(error)
      return false
    }
  }

  /** Whether a control that is drawn is inside el. */
  const holdsControl = el => {
    for (const node of nodesOf(el)) {
      if (node.nodeType !== 1) continue
      tick()
      try {
        if (undrawn.has(node.localName) || isHidden(node)) continue
        if (isControl(node)) {
          const rect = node.getBoundingClientRect()
          if (rect.width > 0 && rect.height > 0 && isShown(getComputedStyle(node))) return true
        }
        if (node.firstElementChild == null && node.shadowRoot == null) continue
        const style = getComputedStyle(node)
        if (style.display !== 'none' && !isSkipped(style, node) && holdsControl(node)) return true
      } catch (error) {
        leaveOut(error)
      }
    }
    return false
  }

  /**
   * Gathers the text in nodes, and adds the elements inside that are read for
   * themselves: controls, elements with an id and, in a block, named ones.
   * at is null for a control's own text, which adds nothing.
   */
  const gather = (nodes, at, g, style, control = false) => {
    for (const node of nodes) {
      try {
        gatherNode(node, at, g, style, control)
      } catch (error) {
        leaveOut(error)
      }
    }
  }
  const gatherNode = (node, at, g, style, control) => {
    if (node.nodeType === 3) {
      if (isShown(style)) {
        const text = textIn(node, style)
        add(g, { text, name: g.muted > 0 ? '' : text, control })
      }
      return
    }
    if (node.nodeType !== 1) return
    tick()
    if (undrawn.has(node.localName) || isHidden(node)) return
    const space = { text: ' ', name: ' ', control }
    if (node.localName === 'br') {
      add(g, space)
      return
    }
    const own = getComputedStyle(node)
    if (own.display === 'none' || isSkipped(own, node)) return
    const apart = own.display !== 'inline' && own.display !== 'contents'
    if (apart) add(g, space)
    if (at == null) {
      if (!isField(node)) gather(nodesOf(node), null, g, own, true)
    } else if (isControl(node)) {
      visit(node, at)
      if (!isField(node)) gather(nodesOf(node), null, g, own, true)
    } else if (isFrame(node.localName)) {
      visit(node, at)
    } else {
      gatherInside(node, own, at, g)
    }
    if (apart) add(g, space)
  }
  const gatherInside = (el, style, at, g) => {
    const shown = isShown(style)
    const name = shown && g.muted === 0 ? nameOf(el) : ''
    const hasID = shown && Boolean(el.getAttribute('id'))
    const box = () => boxOf(el, at)
    const here = !at.clicks && takesClicks(el, style) ? { ...at, clicks: true } : at
    const within = inside(el, style, here, box)
    // An element with no box of its own is where its content is.
    const place = () => (style.display === 'contents' ? runBox([...nodesOf(el)], within) : visibleBox(el, style, box(), at))
    const beside = name !== '' && g.kind === 'block'
    if (beside) emit(el, place(), here, { name, style })
    const replaces = name !== '' && !beside
    if (replaces) {
      add(g, { text: '', name: ` ${name} `, named: true })
      g.muted++
    }
    gather(nodesOf(el), within, g, style)
    if (replaces) g.muted--
    if (hasID && !beside) emit(el, place(), here, { style })
  }

  /** Reads nodes side by side: runs of inline content, and every other element by itself. */
  const readEach = (nodes, at, style, splitAtControls) => {
    let run = []
    const flush = () => {
      while (run.length > 0 && run[run.length - 1].nodeType === 3 && !/\S/.test(run[run.length - 1].data)) run.pop()
      const nodes = run
      run = []
      if (nodes.length === 0) return
      if (nodes.length === 1 && nodes[0].nodeType === 1) {
        visit(nodes[0], at)
        return
      }
      const box = runBox(nodes, at)
      if (!some(box)) {
        for (const node of nodes) if (node.nodeType === 1) visit(node, at)
        return
      }
      const g = gathering('block')
      gather(nodes, at, g, style)
      const { text } = gathered(g)
      if (text !== '') emit(null, box, at, { text, style })
    }
    for (const node of nodes) {
      if (node.nodeType === 3) {
        if (isShown(style) && (run.length > 0 || /\S/.test(node.data))) run.push(node)
      } else if (node.nodeType === 1) {
        // Out of view the style is not needed here, and visit may not need it.
        let isOut = false
        try {
          const box = boxOf(node, at)
          isOut = some(box) && !some(meet(box, at.view))
        } catch (error) {
          leaveOut(error)
          continue
        }
        if (!isOut && isInlineNode(node) && !(splitAtControls && isControl(node))) {
          run.push(node)
        } else {
          flush()
          visit(node, at)
        }
      }
    }
    flush()
  }

  /**
   * Where the walk of a document starts. While a modal dialog is open, the
   * rest of the document takes no input and says so in no attribute, and the
   * dialog is drawn over it, clipped by nothing it is in. The one on top is
   * what a point of the page hits, as its backdrop covers the page.
   */
  const startOf = page => {
    const isModal = el => el.nodeType === 1 && el.matches('dialog:modal')
    try {
      const modals = page.querySelectorAll('dialog:modal')
      const x = page.defaultView.innerWidth / 2
      const y = page.defaultView.innerHeight / 2
      let hit = page.elementFromPoint(x, y)
      for (;;) {
        const inner = hit?.shadowRoot?.elementFromPoint(x, y)
        if (inner == null || inner === hit) break
        hit = inner
      }
      for (; hit != null; hit = hit.assignedSlot ?? hit.parentNode ?? hit.host) if (isModal(hit)) return hit
      const shown = [...modals].filter(el => el.getClientRects().length > 0)
      if (shown.length > 0) return shown[shown.length - 1]
    } catch {
      // A WebView from before :modal, or a page that has hidden one of these.
    }
    return page.documentElement
  }

  const visitInside = (el, at) => {
    for (const node of nodesOf(el)) if (node.nodeType === 1) visit(node, at)
  }

  const visitFrame = (el, box, at) => {
    let page
    try {
      page = el.contentDocument
    } catch {}
    if (page?.documentElement == null) return
    const style = getComputedStyle(el)
    const pad = paddingBox(el, box)
    const sx = (box.r - box.l) / el.offsetWidth
    const sy = (box.b - box.t) / el.offsetHeight
    const x = pad.l + parseFloat(style.paddingLeft) * sx
    const y = pad.t + parseFloat(style.paddingTop) * sy
    const r = pad.r - parseFloat(style.paddingRight) * sx
    const b = pad.b - parseFloat(style.paddingBottom) * sy
    const outer = clipOf(style, at)
    const view = { ...meet(outer, { l: x, t: y, r, b }), w: Math.min(outer.w, r - x), h: Math.min(outer.h, b - y), crop: endless }
    if (!some(view)) return
    sights.set(page, { l: (view.l - x) / sx, t: (view.t - y) / sy, r: (view.r - x) / sx, b: (view.b - y) / sy })
    visit(startOf(page), { x, y, sx, sy, view, clip: view, abs: view, fixed: view, clicks: false })
  }

  const visit = (el, at) => {
    try {
      read(el, at)
    } catch (error) {
      leaveOut(error)
    }
  }
  const read = (el, at) => {
    tick()
    const tag = el.localName
    if (undrawn.has(tag)) return
    const box = boxOf(el, at)
    if (some(box) && !some(meet(box, at.view))) {
      // Out of view: only what is inside may be in it. A section that paints
      // nothing outside its box is not asked for a box in there, which would
      // make Chrome lay out what it skipped.
      if (isFrame(tag) || (el.firstElementChild == null && el.shadowRoot == null) || isHidden(el)) return
      const style = getComputedStyle(el)
      if (style.display === 'none' || isPainted(style) || isSkipped(style, el)) return
      visitInside(el, inside(el, style, at, () => box))
      return
    }
    if (isHidden(el)) return
    const style = getComputedStyle(el)
    if (style.display === 'none') return
    // A section Chrome has not laid out yet has no height, and what is in it
    // cannot show: it is clipped to that box.
    const boxed = !['inline', 'contents'].includes(style.display) && tag !== 'html' && tag !== 'body'
    if (!some(box) && boxed && isPainted(style)) return

    let visible = some(box) ? visibleBox(el, style, box, at) : null
    if (some(box) && !some(visible)) {
      if (!isFrame(tag) && !isPainted(style) && !isSkipped(style, el)) {
        visitInside(el, inside(el, style, at, () => box))
      }
      return
    }
    const here = !at.clicks && takesClicks(el, style) ? { ...at, clicks: true } : at
    const within = inside(el, style, here, () => box)
    const shown = isShown(style)
    const skipped = isSkipped(style, el)
    const nodes = skipped ? [] : [...nodesOf(el)]
    // An element with no box of its own is where its content is.
    const orRun = () => (some(visible) ? visible : runBox(nodes, within))
    const own = shown ? nameOf(el) : ''
    const hasID = shown && Boolean(el.getAttribute('id'))

    if (isFrame(tag)) {
      if (own !== '' || hasID) emit(el, visible, here, { name: own, style })
      if (shown) visitFrame(el, box, at)
      return
    }
    if (!shown) {
      readEach(nodes, within, style, false)
      return
    }
    const field = ['input', 'textarea', 'select'].includes(tag)
    if (isControl(el)) {
      if (field) {
        emit(el, visible, here, { text: valueOf(el, style), name: own, style })
        visitInside(el, within)
        return
      }
      if (!isHost(el) && !skipped && holdsControl(el)) {
        emit(el, orRun(), here, { name: own, style })
        readEach(nodes, within, style, true)
        return
      }
      const g = gathering('control')
      gather(nodes, within, g, style)
      const { text, name } = gathered(g)
      emit(el, orRun(), here, { text, name: own || name, style })
      return
    }
    const titled = isTitled(el)
    if (titled || skipped || holdsOnlyInline(el)) {
      const g = gathering(titled ? 'titled' : 'block')
      gather(nodes, within, g, style)
      const { text, name } = gathered(g)
      const called = own || (titled ? name : '')
      if (text !== '' || called !== '') emit(el, orRun(), here, { text, name: called, style })
      else if (hasID) emit(el, orRun(), here, { style })
      return
    }
    if (own !== '') emit(el, orRun(), here, { name: own, style })
    readEach(nodes, within, style, false)
    if (own === '' && hasID) emit(el, orRun(), here, { style })
  }

  const page = document.scrollingElement ?? document.documentElement
  const sight = window.visualViewport
  const view = {
    l: sight.offsetLeft,
    t: sight.offsetTop,
    r: sight.offsetLeft + sight.width,
    b: sight.offsetTop + sight.height,
    w: sight.width,
    h: sight.height,
    crop: endless
  }
  sights.set(document, view)
  try {
    visit(startOf(document), {
      x: 0,
      y: 0,
      sx: 1,
      sy: 1,
      view,
      clip: view,
      abs: view,
      fixed: view,
      clicks: false
    })
  } catch (error) {
    if (error !== stop && !(error instanceof RangeError)) throw error
    partial = true
  }
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    left: view.l,
    top: view.t,
    width: sight.width,
    height: sight.height,
    scrollable: page.scrollHeight > page.clientHeight + 1 || page.scrollWidth > page.clientWidth + 1,
    partial,
    failure,
    visited,
    ms: performance.now() - began,
    elements
  }
}
