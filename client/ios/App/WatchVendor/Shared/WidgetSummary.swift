import Foundation

struct WidgetSummary: Codable, Equatable {
    var unread: Int
    var working: Int
    var updatedAt: Date
    var enabled: Bool
    static let empty = WidgetSummary(unread: 0, working: 0, updatedAt: .distantPast, enabled: false)
    static var defaults: UserDefaults? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "TaroBirdAppGroup") as? String else { return nil }
        return UserDefaults(suiteName: group)
    }
    static func load() -> WidgetSummary {
        guard let data = defaults?.data(forKey: "watch-summary"),
              let value = try? JSONDecoder().decode(Self.self, from: data) else { return .empty }
        return value
    }
    func save() {
        if let data = try? JSONEncoder().encode(self) { Self.defaults?.set(data, forKey: "watch-summary") }
    }
}
