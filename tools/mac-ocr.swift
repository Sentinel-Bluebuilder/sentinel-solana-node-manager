// Text of a screenshot through macOS's own Vision framework, called as tools/secrets-scan.mjs calls tesseract.
// Homebrew has no ready tesseract for Intel Macs: it built one for 74 minutes and failed (run 51390091455).
//   swiftc -O tools/mac-ocr.swift -o <dir on PATH>/tesseract
//   tesseract <image> stdout --psm 3     the text read, line by line, left to right
//   tesseract --version                  exit 0 (the scanner's "is it installed" check)
//   tesseract --control <out.png>        draws a well-known TEST phrase in a grid, as the app's reveal does: the scan
//                                        must report it, or the reader sees nothing and a clean result means nothing
import AppKit
import Foundation
import Vision

func fail(_ message: String) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(1)
}

let args = Array(CommandLine.arguments.dropFirst())
guard let first = args.first else { fail("usage: tesseract <image> stdout | --version | --control <out.png>") }

if first == "--version" {
  print("mac-ocr (Vision)")
  exit(0)
}

if first == "--control" {
  guard args.count > 1 else { fail("--control needs a file name") }
  let words = ["legal", "winner", "thank", "year", "wave", "sausage", "worth", "useful", "legal", "winner", "thank", "yellow"]
  guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: 900, pixelsHigh: 300, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
    isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
  ), let context = NSGraphicsContext(bitmapImageRep: rep) else { fail("no drawing context") }
  NSGraphicsContext.current = context
  NSColor(calibratedWhite: 0.08, alpha: 1).setFill()
  NSRect(x: 0, y: 0, width: 900, height: 300).fill()
  let style: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 20), .foregroundColor: NSColor.white]
  for (i, word) in words.enumerated() {
    let at = NSPoint(x: 40 + (i % 4) * 210, y: 220 - (i / 4) * 70)
    ("\(i + 1)  \(word)" as NSString).draw(at: at, withAttributes: style)
  }
  context.flushGraphics()
  guard let png = rep.representation(using: .png, properties: [:]) else { fail("no png") }
  do { try png.write(to: URL(fileURLWithPath: args[1])) } catch { fail("control not written: \(error)") }
  exit(0)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["en-US"]
// Words exactly as drawn: a "corrected" key or phrase would no longer match.
request.usesLanguageCorrection = false
do {
  try VNImageRequestHandler(url: URL(fileURLWithPath: first), options: [:]).perform([request])
} catch {
  fail("not read: \(error)")
}
// Vision's origin is at the bottom left: rows of 1 % of the height from the top, then left to right.
let found = (request.results ?? []).sorted { a, b in
  let (rowA, rowB) = (Int(a.boundingBox.midY * 100), Int(b.boundingBox.midY * 100))
  return rowA != rowB ? rowA > rowB : a.boundingBox.minX < b.boundingBox.minX
}
for item in found {
  if let text = item.topCandidates(1).first?.string { print(text) }
}
