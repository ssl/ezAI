// The Swift source of the computer use helper, built once by ./helper.ts. Kept as a string so the compiled daemon needs no extra file.
// Usage: one JSON command on stdin. Prints one JSON line; exit 0 on success, exit 1 with {"error":kind,"message":...} on failure.
export const HELPER_SWIFT = String.raw`import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

struct Fail: Error {
  let kind: String
  let message: String
}

func reply(_ obj: [String: Any], code: Int32) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
  exit(code)
}

func num(_ v: Any?, _ name: String) throws -> Double {
  guard let n = v as? NSNumber, n.doubleValue.isFinite else { throw Fail(kind: "input", message: "\(name) must be a number") }
  return n.doubleValue
}

func point(_ d: [String: Any]) throws -> CGPoint {
  CGPoint(x: try num(d["x"], "x"), y: try num(d["y"], "y"))
}

let modifierKeys: [String: (flag: CGEventFlags, code: CGKeyCode)] = [
  "cmd": (.maskCommand, 55), "shift": (.maskShift, 56), "alt": (.maskAlternate, 58), "ctrl": (.maskControl, 59), "fn": (.maskSecondaryFn, 63),
]

func modifiers(_ v: Any?) throws -> [String] {
  let names = (v as? [String]) ?? []
  for n in names where modifierKeys[n] == nil { throw Fail(kind: "input", message: "unknown modifier \(n)") }
  return names
}

func flags(_ names: [String]) -> CGEventFlags {
  names.reduce(into: CGEventFlags()) { $0.insert(modifierKeys[$1]!.flag) }
}

func source() -> CGEventSource? { CGEventSource(stateID: .hidSystemState) }

func pause(_ ms: UInt32) { usleep(ms * 1000) }

func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton, flags: CGEventFlags = [], clicks: Int64 = 1) {
  let e = CGEvent(mouseEventSource: source(), mouseType: type, mouseCursorPosition: p, mouseButton: button)
  e?.flags = flags
  e?.setIntegerValueField(.mouseEventClickState, value: clicks)
  e?.post(tap: .cghidEventTap)
}

func keyEvent(_ code: CGKeyCode, down: Bool, flags: CGEventFlags, type: CGEventType? = nil) {
  let e = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: down)
  if let type { e?.type = type }
  e?.flags = flags
  e?.post(tap: .cghidEventTap)
}

// Apps that watch flagsChanged see the modifiers go down and up around the key, as with a real keyboard.
func press(_ code: CGKeyCode, _ names: [String]) {
  var held = CGEventFlags()
  for n in names {
    held.insert(modifierKeys[n]!.flag)
    keyEvent(modifierKeys[n]!.code, down: true, flags: held, type: .flagsChanged)
  }
  if let own = modifierKeys.values.first(where: { $0.code == code }) {
    keyEvent(code, down: true, flags: held.union(own.flag), type: .flagsChanged)
    pause(10)
    keyEvent(code, down: false, flags: held, type: .flagsChanged)
  } else {
    keyEvent(code, down: true, flags: held)
    pause(10)
    keyEvent(code, down: false, flags: held)
  }
  for n in names.reversed() {
    held.remove(modifierKeys[n]!.flag)
    keyEvent(modifierKeys[n]!.code, down: false, flags: held, type: .flagsChanged)
  }
}

func typeText(_ text: String) {
  for (i, line) in text.components(separatedBy: "\n").enumerated() {
    if i > 0 { press(36, []) }
    let units = Array(line.utf16)
    var start = 0
    while start < units.count {
      var end = min(start + 20, units.count)
      if end < units.count, UTF16.isLeadSurrogate(units[end - 1]) { end -= 1 }
      let chunk = Array(units[start..<end])
      for down in [true, false] {
        let e = CGEvent(keyboardEventSource: source(), virtualKey: 0, keyDown: down)
        e?.flags = []
        e?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        e?.post(tap: .cghidEventTap)
      }
      start = end
      pause(15)
    }
  }
}

func buttonTypes(_ name: String) throws -> (CGEventType, CGEventType, CGMouseButton) {
  switch name {
  case "left": return (.leftMouseDown, .leftMouseUp, .left)
  case "right": return (.rightMouseDown, .rightMouseUp, .right)
  case "middle": return (.otherMouseDown, .otherMouseUp, .center)
  default: throw Fail(kind: "input", message: "unknown button \(name)")
  }
}

func run(_ cmd: [String: Any]) throws -> [String: Any] {
  let op = cmd["op"] as? String ?? ""
  switch op {
  case "info":
    let id = CGMainDisplayID()
    let b = CGDisplayBounds(id)
    let pixels = CGDisplayCopyDisplayMode(id).map { Double($0.pixelWidth) } ?? Double(b.width)
    return [
      "screen": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted(),
      "display": ["x": b.origin.x, "y": b.origin.y, "width": b.width, "height": b.height, "scale": b.width > 0 ? pixels / Double(b.width) : 1],
    ]
  case "cursor":
    let p = CGEvent(source: nil)?.location ?? .zero
    return ["x": p.x, "y": p.y]
  case "move", "click", "drag", "scroll", "key", "type":
    break
  default:
    throw Fail(kind: "input", message: "unknown op \(op)")
  }
  guard AXIsProcessTrusted() else { throw Fail(kind: "accessibility", message: "Accessibility permission is missing") }
  switch op {
  case "move":
    mouse(.mouseMoved, try point(cmd), .left)
  case "click":
    let p = try point(cmd)
    let (downType, upType, button) = try buttonTypes(cmd["button"] as? String ?? "left")
    let count = Int64(max(1, min(3, (cmd["count"] as? NSNumber)?.intValue ?? 1)))
    let f = flags(try modifiers(cmd["modifiers"]))
    mouse(.mouseMoved, p, button)
    pause(20)
    for n in 1...count {
      mouse(downType, p, button, flags: f, clicks: n)
      pause(10)
      mouse(upType, p, button, flags: f, clicks: n)
      if n < count { pause(40) }
    }
  case "drag":
    guard let fromD = cmd["from"] as? [String: Any], let toD = cmd["to"] as? [String: Any] else {
      throw Fail(kind: "input", message: "drag needs from and to")
    }
    let from = try point(fromD), to = try point(toD)
    mouse(.mouseMoved, from, .left)
    pause(20)
    mouse(.leftMouseDown, from, .left)
    let steps = 12
    for i in 1...steps {
      let t = Double(i) / Double(steps)
      pause(15)
      mouse(.leftMouseDragged, CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t), .left)
    }
    pause(20)
    mouse(.leftMouseUp, to, .left)
  case "scroll":
    let p = try point(cmd)
    let dx = Int32(max(-100, min(100, try num(cmd["dx"] ?? 0, "dx")))), dy = Int32(max(-100, min(100, try num(cmd["dy"] ?? 0, "dy"))))
    mouse(.mouseMoved, p, .left)
    pause(20)
    let e = CGEvent(scrollWheelEvent2Source: source(), units: .line, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)
    e?.post(tap: .cghidEventTap)
  case "key":
    guard let strokes = cmd["strokes"] as? [[String: Any]] else { throw Fail(kind: "input", message: "key needs strokes") }
    for s in strokes {
      let code = try num(s["code"], "code")
      guard code >= 0, code < 128 else { throw Fail(kind: "input", message: "key code out of range") }
      press(CGKeyCode(code), try modifiers(s["modifiers"]))
      pause(20)
    }
  default:
    guard let text = cmd["text"] as? String else { throw Fail(kind: "input", message: "type needs text") }
    typeText(text)
  }
  return ["ok": true]
}

do {
  guard let cmd = try JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile()) as? [String: Any]
  else { throw Fail(kind: "input", message: "expected one JSON command") }
  reply(try run(cmd), code: 0)
} catch let f as Fail {
  reply(["error": f.kind, "message": f.message], code: 1)
} catch {
  reply(["error": "input", "message": String(describing: error)], code: 1)
}
`;
