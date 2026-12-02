import Foundation
import TaroBirdWatchCore

enum LocalStore {
    static func url(_ name: String) throws -> URL {
        let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                     appropriateFor: nil, create: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var result = directory.appendingPathComponent(name)
        var values = URLResourceValues(); values.isExcludedFromBackup = true
        if FileManager.default.fileExists(atPath: result.path) { try result.setResourceValues(values) }
        return result
    }

    static func read<T: Decodable>(_ type: T.Type, name: String) throws -> T? {
        let path = try url(name)
        guard FileManager.default.fileExists(atPath: path.path) else { return nil }
        let attributes = try FileManager.default.attributesOfItem(atPath: path.path)
        guard let size = attributes[.size] as? NSNumber, size.intValue <= Wire.maxCacheBytes else { throw ContractError.oversized }
        let data = try Data(contentsOf: path)
        guard data.count <= Wire.maxCacheBytes else { throw ContractError.oversized }
        let decoder = JSONDecoder(); decoder.dateDecodingStrategy = .millisecondsSince1970
        return try decoder.decode(type, from: data)
    }

    static func write<T: Encodable>(_ value: T, name: String) throws {
        let encoder = JSONEncoder(); encoder.dateEncodingStrategy = .millisecondsSince1970
        let data = try encoder.encode(value)
        guard data.count <= Wire.maxCacheBytes else { throw ContractError.oversized }
        var path = try url(name)
        try data.write(to: path, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var values = URLResourceValues(); values.isExcludedFromBackup = true
        try path.setResourceValues(values)
    }
}

func L(_ chinese: String, _ english: String) -> String {
    Locale.preferredLanguages.first?.hasPrefix("zh") == true ? chinese : english
}
