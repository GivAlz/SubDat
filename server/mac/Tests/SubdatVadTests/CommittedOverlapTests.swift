import XCTest
@testable import SubdatVad

final class CommittedOverlapTests: XCTestCase {
    private func count(_ tail: [String], _ end: Double, _ words: [(String, Double, Double)]) -> Int {
        committedOverlapCount(tail: tail, tailEndSec: end, words: words.map { (norm: $0.0, start: $0.1, end: $0.2) })
    }

    func testRealRepeatIsKept() {
        // Times from a real run: "...and then he sat down," | "down on the cold wet ground"
        XCTAssertEqual(count(["he", "sat", "down"], 40.25, [("down", 40.45, 40.75), ("on", 40.75, 40.88)]), 0)
        XCTAssertEqual(count(["no", "no"], 10, [("no", 10.02, 10.3), ("no", 10.35, 10.6)]), 0)
    }

    func testEchoIsDropped() {
        XCTAssertEqual(count(["he", "sat", "down"], 40.25, [("down", 40.25, 40.35), ("on", 40.5, 40.6)]), 1)
        XCTAssertEqual(count(["sat", "down"], 40.25, [("sat", 39.8, 40.0), ("down", 40.0, 40.3), ("on", 40.5, 40.6)]), 2)
        // Echo of a word that is then really repeated: only the echo goes.
        XCTAssertEqual(count(["down"], 40.25, [("down", 40.25, 40.32), ("down", 40.45, 40.75)]), 1)
    }

    func testNoMatch() {
        XCTAssertEqual(count([], 0, [("a", 0, 0.1)]), 0)
        XCTAssertEqual(count(["a"], 1, []), 0)
        XCTAssertEqual(count(["a"], 1, [("b", 1, 1.05)]), 0)
    }
}
