// Replaces the private LucideCanvas in OpenUIIntelligentUI/Media/LucideGlyph.swift.
// A single Canvas (even Select's 16pt chevron) starts a RenderBox GPU pass on macOS.
// Keep the original Lucide artwork, drawing order and tint, using ordinary SwiftUI paths.
private struct LucidePaths: View, Equatable {
    let artwork: LucideGlyph.Artwork
    let tint: Color
    let lineWidth: CGFloat

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.artwork === rhs.artwork && lhs.tint == rhs.tint && lhs.lineWidth == rhs.lineWidth
    }

    var body: some View {
        let shapes = artwork.shapes
        GeometryReader { geometry in
            let size = geometry.size
            let scale = min(size.width, size.height) / 24
            let transform = CGAffineTransform(
                translationX: (size.width - 24 * scale) / 2,
                y: (size.height - 24 * scale) / 2
            ).scaledBy(x: scale, y: scale)
            let stroke = StrokeStyle(lineWidth: lineWidth * scale, lineCap: .round, lineJoin: .round)
            ForEach(shapes.indices, id: \.self) { index in
                let shape = shapes[index]
                let path = shape.path.applying(transform)
                if shape.filled { path.fill(tint) }
                path.stroke(tint, style: stroke)
            }
        }
    }
}
