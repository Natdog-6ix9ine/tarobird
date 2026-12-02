import Foundation

/// Local voice-friendly matching. No fuzzy auto-selection or cross-host lookup.
public enum ConversationSearch {
    private static func normalized(_ text: String) -> String {
        let folded = text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: Locale(identifier: "en_US_POSIX"))
        let ignored = CharacterSet.punctuationCharacters.union(.whitespacesAndNewlines)
        return String(String.UnicodeScalarView(folded.unicodeScalars.filter { !ignored.contains($0) }))
    }
    public static func matches(_ conversation: WatchConversation, query: String) -> Bool {
        var query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if query.isEmpty { return true }
        // Dictation often returns a short instruction and terminal punctuation.
        for prefix in ["帮我找一下", "帮我找", "找一下", "查找", "打开", "find ", "search for "] {
            if query.lowercased().hasPrefix(prefix) { query = String(query.dropFirst(prefix.count)); break }
        }
        let term = normalized(query)
        guard !term.isEmpty else { return false }
        return [conversation.title, conversation.botName, conversation.botName + conversation.title,
                conversation.title + conversation.botName].contains { normalized($0).contains(term) }
    }
}
