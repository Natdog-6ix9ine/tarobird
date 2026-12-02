import Foundation

/// Recover authoritative phone receipts without regressing a terminal state.
public func mergeRecoveredReceipts(existing: [Receipt], recovered: [Receipt], scope: String) -> [Receipt] {
    var order: [String] = []
    var values: [String: Receipt] = [:]
    for receipt in existing + recovered {
        guard receipt.scope == scope, Wire.identifier(receipt.id),
              [.phoneAccepted, .delivered, .rejected].contains(receipt.state) else { continue }
        if let old = values[receipt.id], old.state.terminal { continue }
        if values[receipt.id] == nil { order.append(receipt.id) }
        values[receipt.id] = receipt
    }
    return order.suffix(64).compactMap { values[$0] }
}
