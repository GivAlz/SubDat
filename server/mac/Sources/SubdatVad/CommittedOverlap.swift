/// How many leading `words` of a window repeat the last committed words (`tail`, normalized, ending at
/// `tailEndSec`): their audio was cut a little early, so the end of it was heard again.
/// Matching text is not enough: the window starts where the committed words end, so a word really said
/// twice ("he sat down, down on the ground") matches too. An echo is only the last sliver of the
/// committed word, so its middle lies at that word's end; saying the word again takes time.
/// Same rule in server/other/subdat_server.c (session_strip_committed_overlap_words).
public let echoSlackSec = 0.1

public func committedOverlapCount(
    tail: [String], tailEndSec: Double, words: [(norm: String, start: Double, end: Double)]
) -> Int {
    for k in stride(from: min(tail.count, words.count), through: 1, by: -1) {
        let last = words[k - 1]
        if (last.start + last.end) / 2 <= tailEndSec + echoSlackSec,
           tail.suffix(k).elementsEqual(words.prefix(k).map(\.norm)) {
            return k
        }
    }
    return 0
}
