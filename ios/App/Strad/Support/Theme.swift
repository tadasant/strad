import SwiftUI

/// The console's palette (`src/ui/render.ts`): a warm paper ground, white cards, near-black
/// ink, one accent. Screens take their colours from here.
enum Theme {
    static let ground = Color(light: 0xF6F5F2, dark: 0x111110)
    static let card = Color(light: 0xFFFFFF, dark: 0x1D1C1A)
    static let hairline = Color(light: 0xE4E1DB, dark: 0x2E2C29)
    static let ink = Color(light: 0x111111, dark: 0xF2F0EC)
    static let muted = Color(light: 0x777777, dark: 0x9A968F)
    static let accent = Color.accentColor
}

extension Color {
    init(light: UInt32, dark: UInt32) {
        self.init(UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255,
                green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255,
                alpha: 1
            )
        })
    }
}
