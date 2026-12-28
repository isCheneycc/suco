// swift-tools-version:6.4
import PackageDescription

let package = Package(
    name: "SucoOpenUI",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        .library(name: "SucoOpenUICore", targets: ["SucoOpenUICore"]),
        .library(name: "SucoOpenUIMacOS", type: .static, targets: ["SucoOpenUIMacOS"]),
    ],
    dependencies: [
        // Pinned to the exact reviewed upstream commit for reproducible builds across macOS and future iOS.
        .package(url: "https://github.com/thesysdev/openui.git", revision: "5b9dc3dbfb762894a98d3fa5a59c6c1405cf5070"),
    ],
    targets: [
        .target(
            name: "SucoOpenUICore",
            dependencies: [
                .product(name: "OpenUI", package: "openui"),
                .product(name: "OpenUILang", package: "openui"),
                .product(name: "OpenUIIntelligentUI", package: "openui"),
            ]
        ),
        .target(
            name: "SucoOpenUIMacOS",
            dependencies: ["SucoOpenUICore"]
        ),
        .testTarget(
            name: "SucoOpenUICoreTests",
            dependencies: [
                "SucoOpenUICore",
                .product(name: "OpenUI", package: "openui"),
                .product(name: "OpenUILang", package: "openui"),
                .product(name: "OpenUIIntelligentUI", package: "openui"),
            ]
        ),
    ]
)
