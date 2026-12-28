import Foundation

/// Whether `text` is written without spaces between words: Chinese and Japanese always, and with "auto" a
/// text whose letters are mostly Chinese characters or kana. cohere-metal times such a text token by token
/// (a character or a few) by this same rule (`WordTimes.isTimedByToken`, not public).
public func isUnspaced(_ text: String, language: String) -> Bool {
    guard language == "auto" else { return language == "zh" || language == "ja" }
    var letters = 0, unspaced = 0
    for s in text.unicodeScalars where s.properties.generalCategory.isLetter {
        letters += 1
        switch s.value {
        case 0x4E00...0x9FFF, 0x3400...0x4DBF, 0x20000...0x2A6DF, 0x2A700...0x2CEAF, 0xF900...0xFAFF, 0x2F800...0x2FA1F,
             0x3040...0x30FF, 0x31F0...0x31FF, 0xFF66...0xFF9F: unspaced += 1
        default: break
        }
    }
    return 2 * unspaced > letters
}

private extension Unicode.GeneralCategory {
    var isLetter: Bool {
        switch self {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter: return true
        default: return false
        }
    }
}

/// The timed tokens of an unspaced `text` have no punctuation or spaces. Gives each token its piece of `text`
/// back, so that joined they are the whole text again: a space or an opening bracket goes to the token after it,
/// anything else to the token before. nil if the tokens are not those of `text`.
public func restorePunctuation(_ tokens: [String], in text: String) -> [String]? {
    // The engine splits the NFKC form of the text ("，" is "," there); the pieces keep the original.
    func scalars(_ s: String) -> [Unicode.Scalar] {
        s.precomposedStringWithCompatibilityMapping.unicodeScalars.filter { !$0.properties.isWhitespace }
    }
    let wanted = tokens.map(scalars)
    var pieces: [String] = []
    var piece = "" // the token being read, or what goes in front of the next one
    var read = 0 // scalars of that token read so far
    for c in text {
        let part = scalars(String(c))
        if pieces.count < wanted.count, !part.isEmpty, wanted[pieces.count].dropFirst(read).starts(with: part) {
            piece.append(c)
            read += part.count
            if read == wanted[pieces.count].count {
                pieces.append(piece)
                piece = ""
                read = 0
            }
        } else if read > 0 {
            guard part.isEmpty else { return nil }
            piece.append(c)
        } else if pieces.isEmpty || !piece.isEmpty || part.isEmpty || c.opensBracket {
            piece.append(c)
        } else {
            pieces[pieces.count - 1].append(c)
        }
    }
    guard read == 0, !pieces.isEmpty, pieces.count == wanted.count else { return nil }
    pieces[pieces.count - 1] += piece
    return pieces
}

private extension Character {
    var opensBracket: Bool {
        switch unicodeScalars.first?.properties.generalCategory {
        case .openPunctuation, .initialPunctuation: return true
        default: return false
        }
    }
}
