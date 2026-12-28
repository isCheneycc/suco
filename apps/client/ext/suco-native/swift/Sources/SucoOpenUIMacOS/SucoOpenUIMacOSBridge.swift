#if os(macOS)
import AppKit
import Foundation
import OpenUIIntelligentUI
import SucoOpenUICore
import SwiftUI

public typealias SucoOpenUISizeCallback = @convention(c) (
    UnsafeMutableRawPointer?,
    Float,
    Float
) -> Void

public typealias SucoOpenUIEventCallback = @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>,
    Int,
    UnsafePointer<CChar>,
    Int
) -> Void

/// Flipped AppKit container that hosts SwiftUI's `NSHostingView<SucoOpenUIRootView>` inside NSH's
/// `NshView`. Exclusively owns platform height measurement, 32,000pt clamping, width-change
/// remeasurement, focus traversal, and scroll wheel passthrough — never calling back into
/// `SucoOpenUIHostModel` or affecting program rendering state (DIP).
@MainActor
final class SucoOpenUIContainerView: NSView {
    static let maxMeasuredHeight: CGFloat = 32_000

    private let hostingController: NSHostingController<SucoOpenUIRootView>
    private var hostingView: NSView { hostingController.view }
    private let onMeasureWidth: (CGFloat) -> Void
    private var lastMeasuredWidth: CGFloat = 0
    private var currentContentHeight: CGFloat = 0

    override var isFlipped: Bool { true }

    init(rootView: SucoOpenUIRootView, onMeasureWidth: @escaping (CGFloat) -> Void) {
        self.hostingController = NSHostingController(rootView: rootView)
        self.onMeasureWidth = onMeasureWidth
        super.init(frame: .zero)

        wantsLayer = true
        layer?.masksToBounds = false

        // Prevent NSHostingController from pushing min/max Auto Layout constraints up into NSH's window.
        hostingController.sizingOptions = []
        hostingView.translatesAutoresizingMaskIntoConstraints = true
        hostingView.autoresizingMask = []
        hostingView.wantsLayer = true
        hostingView.layer?.backgroundColor = NSColor.clear.cgColor
        hostingView.frame = bounds
        addSubview(hostingView)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        nil
    }

    func applyAppearance(_ mode: IntelligentUIMode) {
        let target: NSAppearance.Name = mode == .dark ? .darkAqua : .aqua
        appearance = NSAppearance(named: target)
    }

    static func clampHeight(_ rawHeight: CGFloat) -> CGFloat {
        guard rawHeight.isFinite && rawHeight > 0 else { return 0 }
        return min(ceil(rawHeight), maxMeasuredHeight)
    }

    @discardableResult
    func updateContentHeight(_ rawHeight: CGFloat) -> CGFloat {
        let safe = Self.clampHeight(rawHeight)
        if abs(safe - currentContentHeight) >= 0.5 || (safe == 0 && currentContentHeight != 0) {
            currentContentHeight = safe
            syncHostingViewFrame()
        }
        return safe
    }

    private func syncHostingViewFrame() {
        let h = currentContentHeight > 0 ? currentContentHeight : max(bounds.height, 0)
        let target = NSRect(x: 0, y: 0, width: max(bounds.width, 0), height: h)
        if hostingView.frame != target {
            hostingView.frame = target
        }
    }

    func measureHeight(forWidth width: CGFloat) -> CGFloat {
        guard width.isFinite && width > 1 else { return 0 }
        let fitted = hostingController.sizeThatFits(in: CGSize(width: width, height: Self.maxMeasuredHeight))
        return Self.clampHeight(fitted.height)
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        syncHostingViewFrame()
        if newSize.width.isFinite && newSize.width > 1 && abs(newSize.width - lastMeasuredWidth) >= 0.5 {
            lastMeasuredWidth = newSize.width
            onMeasureWidth(newSize.width)
        }
    }

    override func layout() {
        super.layout()
        syncHostingViewFrame()
        if bounds.width.isFinite && bounds.width > 1 && abs(bounds.width - lastMeasuredWidth) >= 0.5 {
            lastMeasuredWidth = bounds.width
            onMeasureWidth(bounds.width)
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        if let event = NSApp.currentEvent, event.type == .scrollWheel {
            if shouldPassScrollToNsh(hit: hit, event: event) {
                return nil
            }
        }
        return hit
    }

    /// Passes wheel/trackpad scroll events to NSH's outer `MessageList` unless an inner `NSScrollView`
    /// inside this OpenUI block actually has overflow along the dominant scroll axis (e.g. a horizontal
    /// Carousel/Table/Chart on horizontal swipe, or a multiline TextArea on vertical scroll).
    private func shouldPassScrollToNsh(hit: NSView, event: NSEvent) -> Bool {
        let dx = abs(event.scrollingDeltaX)
        let dy = abs(event.scrollingDeltaY)
        let horizontal = dx > dy && dx > 0.01

        var current: NSView? = hit
        while let view = current, view !== self {
            if let scrollView = view as? NSScrollView, let document = scrollView.documentView {
                let clipBounds = scrollView.contentView.bounds
                let docBounds = document.bounds
                if horizontal {
                    if docBounds.width > clipBounds.width + 1 {
                        return false
                    }
                } else if docBounds.height > clipBounds.height + 1 {
                    return false
                }
            }
            current = view.superview
        }
        return true
    }

    func focusFirstControl(backward: Bool) -> Bool {
        guard let window else { return false }
        let candidates = collectFocusableViews(in: hostingView)
        guard let target = backward ? candidates.last : candidates.first else {
            return false
        }
        return window.makeFirstResponder(target)
    }

    func blurIfFocused() {
        guard let window,
              let responder = window.firstResponder as? NSView,
              responder === self || responder.isDescendant(of: self)
        else {
            return
        }
        window.makeFirstResponder(nil)
    }

    private func collectFocusableViews(in root: NSView) -> [NSView] {
        var result: [NSView] = []
        var stack: [NSView] = [root]
        while let view = stack.popLast() {
            if view.isHidden || view.alphaValue <= 0.01 { continue }
            if view !== hostingView && view !== self && view.acceptsFirstResponder && view.canBecomeKeyView {
                result.append(view)
            }
            for subview in view.subviews.reversed() {
                stack.append(subview)
            }
        }
        return result
    }
}

@MainActor
final class SucoOpenUIMacOSInstance {
    let model: SucoOpenUIHostModel
    let container: SucoOpenUIContainerView
    private var userData: UnsafeMutableRawPointer?
    private let onSize: SucoOpenUISizeCallback?
    private let onEvent: SucoOpenUIEventCallback?
    private var isDestroyed = false
    private var lastSentWidth: Float = -1
    private var lastSentHeight: Float = -1
    private var lastKnownWidth: CGFloat = 0

    init(
        userData: UnsafeMutableRawPointer?,
        onSize: SucoOpenUISizeCallback?,
        onEvent: SucoOpenUIEventCallback?
    ) {
        self.model = SucoOpenUIHostModel()
        self.userData = userData
        self.onSize = onSize
        self.onEvent = onEvent

        var widthHandler: ((CGFloat) -> Void)?
        var geometryHeightHandler: ((CGFloat) -> Void)?
        self.container = SucoOpenUIContainerView(
            rootView: SucoOpenUIRootView(
                model: model,
                onGeometryHeightChanged: { height in
                    geometryHeightHandler?(height)
                }
            ),
            onMeasureWidth: { width in
                widthHandler?(width)
            }
        )

        widthHandler = { [weak self] width in
            guard let self, !self.isDestroyed else { return }
            self.lastKnownWidth = width
            let measured = self.container.measureHeight(forWidth: width)
            let clamped = self.container.updateContentHeight(measured)
            self.emitSize(width: width, height: clamped)
        }

        geometryHeightHandler = { [weak self] rawHeight in
            guard let self, !self.isDestroyed else { return }
            let clamped = self.container.updateContentHeight(rawHeight)
            let width = self.container.bounds.width > 1 ? self.container.bounds.width : self.lastKnownWidth
            self.emitSize(width: width, height: clamped)
        }

        self.model.onEvent = { [weak self] name, json in
            guard let self, !self.isDestroyed, let callback = self.onEvent, let ctx = self.userData else {
                return
            }
            name.withCString { namePtr in
                json.withCString { jsonPtr in
                    callback(ctx, namePtr, name.utf8.count, jsonPtr, json.utf8.count)
                }
            }
        }

        self.model.onThemeChanged = { [weak self] mode in
            self?.container.applyAppearance(mode)
        }
        self.container.applyAppearance(self.model.theme)
    }

    func updateSnapshot(jsonData: Data) {
        guard !isDestroyed else { return }
        model.applySnapshotJSON(jsonData)
        let width = container.bounds.width > 1 ? container.bounds.width : lastKnownWidth
        if model.renderedSource.isEmpty {
            let clamped = container.updateContentHeight(0)
            emitSize(width: width, height: clamped)
        } else if width > 1 {
            let measured = container.measureHeight(forWidth: width)
            if measured > 0 {
                let clamped = container.updateContentHeight(measured)
                emitSize(width: width, height: clamped)
            }
        }
    }

    func runCommand(name: String) {
        guard !isDestroyed else { return }
        if name == "remeasure" {
            let width = container.bounds.width > 1 ? container.bounds.width : lastKnownWidth
            if width > 1 {
                let measured = container.measureHeight(forWidth: width)
                let clamped = container.updateContentHeight(measured)
                emitSize(width: width, height: clamped)
            }
        }
    }

    func destroy() {
        guard !isDestroyed else { return }
        isDestroyed = true
        userData = nil
        model.onEvent = nil
        model.onThemeChanged = nil
        container.removeFromSuperview()
    }

    private func emitSize(width: CGFloat, height: CGFloat) {
        guard !isDestroyed, let callback = onSize, let ctx = userData else { return }
        let safeW = width.isFinite && width > 0 ? width : 0
        let safeH = SucoOpenUIContainerView.clampHeight(height)
        let w = Float(safeW)
        let h = Float(safeH)
        if abs(w - lastSentWidth) < 0.5 && abs(h - lastSentHeight) < 0.5 {
            return
        }
        lastSentWidth = w
        lastSentHeight = h
        callback(ctx, w, h)
    }
}

// MARK: - C ABI exports for Rust `suco-native`

@_cdecl("suco_openui_create")
public func suco_openui_create(
    _ userData: UnsafeMutableRawPointer?,
    _ onSize: SucoOpenUISizeCallback?,
    _ onEvent: SucoOpenUIEventCallback?
) -> UnsafeMutableRawPointer {
    let userDataBits = userData.map { UInt(bitPattern: $0) } ?? 0
    let bits: UInt = MainActor.assumeIsolated {
        let ptr = userDataBits == 0 ? nil : UnsafeMutableRawPointer(bitPattern: userDataBits)
        let instance = SucoOpenUIMacOSInstance(userData: ptr, onSize: onSize, onEvent: onEvent)
        return UInt(bitPattern: Unmanaged.passRetained(instance).toOpaque())
    }
    return UnsafeMutableRawPointer(bitPattern: bits)!
}

@_cdecl("suco_openui_get_view")
public func suco_openui_get_view(_ handle: UnsafeMutableRawPointer) -> UnsafeMutableRawPointer {
    let handleBits = UInt(bitPattern: handle)
    let bits: UInt = MainActor.assumeIsolated {
        let ptr = UnsafeMutableRawPointer(bitPattern: handleBits)!
        let instance = Unmanaged<SucoOpenUIMacOSInstance>.fromOpaque(ptr).takeUnretainedValue()
        return UInt(bitPattern: Unmanaged.passUnretained(instance.container).toOpaque())
    }
    return UnsafeMutableRawPointer(bitPattern: bits)!
}

@_cdecl("suco_openui_update_snapshot")
public func suco_openui_update_snapshot(
    _ handle: UnsafeMutableRawPointer,
    _ jsonPtr: UnsafePointer<UInt8>?,
    _ jsonLen: Int
) {
    let data: Data
    if let jsonPtr, jsonLen > 0 {
        data = Data(bytes: jsonPtr, count: jsonLen)
    } else {
        data = Data()
    }
    let handleBits = UInt(bitPattern: handle)
    MainActor.assumeIsolated {
        let ptr = UnsafeMutableRawPointer(bitPattern: handleBits)!
        let instance = Unmanaged<SucoOpenUIMacOSInstance>.fromOpaque(ptr).takeUnretainedValue()
        instance.updateSnapshot(jsonData: data)
    }
}

@_cdecl("suco_openui_command")
public func suco_openui_command(
    _ handle: UnsafeMutableRawPointer,
    _ namePtr: UnsafePointer<UInt8>,
    _ nameLen: Int
) {
    guard nameLen > 0 else { return }
    let name = String(decoding: UnsafeBufferPointer(start: namePtr, count: nameLen), as: UTF8.self)
    let handleBits = UInt(bitPattern: handle)
    MainActor.assumeIsolated {
        let ptr = UnsafeMutableRawPointer(bitPattern: handleBits)!
        let instance = Unmanaged<SucoOpenUIMacOSInstance>.fromOpaque(ptr).takeUnretainedValue()
        instance.runCommand(name: name)
    }
}

@_cdecl("suco_openui_focus")
public func suco_openui_focus(_ handle: UnsafeMutableRawPointer, _ backward: Bool) -> Bool {
    let handleBits = UInt(bitPattern: handle)
    return MainActor.assumeIsolated {
        let ptr = UnsafeMutableRawPointer(bitPattern: handleBits)!
        let instance = Unmanaged<SucoOpenUIMacOSInstance>.fromOpaque(ptr).takeUnretainedValue()
        return instance.container.focusFirstControl(backward: backward)
    }
}

@_cdecl("suco_openui_blur")
public func suco_openui_blur(_ handle: UnsafeMutableRawPointer) {
    let handleBits = UInt(bitPattern: handle)
    MainActor.assumeIsolated {
        let ptr = UnsafeMutableRawPointer(bitPattern: handleBits)!
        let instance = Unmanaged<SucoOpenUIMacOSInstance>.fromOpaque(ptr).takeUnretainedValue()
        instance.container.blurIfFocused()
    }
}

@_cdecl("suco_openui_destroy")
public func suco_openui_destroy(_ handle: UnsafeMutableRawPointer) {
    let handleBits = UInt(bitPattern: handle)
    MainActor.assumeIsolated {
        let ptr = UnsafeMutableRawPointer(bitPattern: handleBits)!
        let instance = Unmanaged<SucoOpenUIMacOSInstance>.fromOpaque(ptr).takeRetainedValue()
        instance.destroy()
    }
}

@_cdecl("suco_openui_copy_spec_json")
public func suco_openui_copy_spec_json(_ outLen: UnsafeMutablePointer<Int>) -> UnsafeMutablePointer<CChar>? {
    let spec = SucoOpenUISpecExport.specWithPromptOptionsJSON()
    let utf8 = Array(spec.utf8)
    let buf = UnsafeMutablePointer<CChar>.allocate(capacity: utf8.count + 1)
    for (idx, byte) in utf8.enumerated() {
        buf[idx] = CChar(bitPattern: byte)
    }
    buf[utf8.count] = 0
    outLen.pointee = utf8.count
    return buf
}

@_cdecl("suco_openui_free_string")
public func suco_openui_free_string(_ ptr: UnsafeMutablePointer<CChar>?) {
    ptr?.deallocate()
}
#endif
