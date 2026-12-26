import AppKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: icon_gen <output_iconset_dir>\n", stderr)
    exit(1)
}

let outDir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

let specs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

func drawIcon(size: Int) -> Data? {
    let s = CGFloat(size)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: size,
        height: size,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }

    let inset = s * 0.06
    let rect = CGRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
    let radius = s * 0.22
    let bgPath = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
    ctx.addPath(bgPath)
    ctx.clip()

    // Deep studio slate gradient
    let gradColors = [
        CGColor(red: 0.11, green: 0.16, blue: 0.30, alpha: 1.0),
        CGColor(red: 0.05, green: 0.08, blue: 0.15, alpha: 1.0),
    ] as CFArray
    if let grad = CGGradient(colorsSpace: colorSpace, colors: gradColors, locations: [0.0, 1.0]) {
        ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: s), end: CGPoint(x: s, y: 0), options: [])
    }

    // Subtle pearl border
    ctx.resetClip()
    ctx.addPath(bgPath)
    ctx.setStrokeColor(CGColor(red: 0.89, green: 0.93, blue: 1.0, alpha: 0.22))
    ctx.setLineWidth(max(1.0, s * 0.015))
    ctx.strokePath()

    // Hierarchy node graph glyph: Top Antigravity hub -> Blue (DeepSeek) & Red (Ember) & Lavender (Mina)
    let top = CGPoint(x: s * 0.50, y: s * 0.72)
    let left = CGPoint(x: s * 0.28, y: s * 0.38)
    let right = CGPoint(x: s * 0.72, y: s * 0.38)
    let bottom = CGPoint(x: s * 0.50, y: s * 0.23)

    ctx.setLineWidth(max(1.5, s * 0.036))
    ctx.setLineCap(.round)

    // Beams
    ctx.setStrokeColor(CGColor(red: 0.38, green: 0.65, blue: 0.98, alpha: 0.78))
    ctx.move(to: top); ctx.addLine(to: left); ctx.strokePath()

    ctx.setStrokeColor(CGColor(red: 0.97, green: 0.44, blue: 0.44, alpha: 0.78))
    ctx.move(to: top); ctx.addLine(to: right); ctx.strokePath()

    ctx.setStrokeColor(CGColor(red: 0.72, green: 0.58, blue: 0.96, alpha: 0.58))
    ctx.move(to: top); ctx.addLine(to: bottom); ctx.strokePath()

    func drawNode(_ p: CGPoint, _ r: CGFloat, _ color: CGColor) {
        ctx.setFillColor(color)
        ctx.fillEllipse(in: CGRect(x: p.x - r, y: p.y - r, width: r * 2, height: r * 2))
    }

    drawNode(top, s * 0.088, CGColor(red: 0.93, green: 0.95, blue: 0.99, alpha: 1.0))
    drawNode(left, s * 0.068, CGColor(red: 0.38, green: 0.65, blue: 0.98, alpha: 1.0))
    drawNode(right, s * 0.068, CGColor(red: 0.97, green: 0.44, blue: 0.44, alpha: 1.0))
    drawNode(bottom, s * 0.056, CGColor(red: 0.72, green: 0.58, blue: 0.96, alpha: 1.0))

    guard let cgImage = ctx.makeImage() else { return nil }
    let rep = NSBitmapImageRep(cgImage: cgImage)
    return rep.representation(using: .png, properties: [:])
}

for (name, size) in specs {
    if let png = drawIcon(size: size) {
        try png.write(to: outDir.appendingPathComponent(name))
    }
}
