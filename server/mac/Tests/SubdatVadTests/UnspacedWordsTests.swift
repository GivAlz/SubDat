import XCTest
@testable import SubdatVad

final class UnspacedWordsTests: XCTestCase {
    func testPunctuationAndSpacesComeBack() {
        XCTAssertEqual(restorePunctuation(["今天", "早上", "我", "去"], in: "今天早上，我去。"), ["今天", "早上，", "我", "去。"])
        XCTAssertEqual(restorePunctuation(["用", "i", "Phone", "拍"], in: "用 iPhone 拍！"), ["用", " i", "Phone", " 拍！"])
        XCTAssertEqual(restorePunctuation(["彼", "は", "はい", "と"], in: "「彼は『はい』と」"), ["「彼", "は", "『はい』", "と」"])
        // The engine's tokens are in NFKC form: full-width letters are changed there.
        XCTAssertEqual(restorePunctuation(["ABC", "ガ"], in: "ＡＢＣ、ガ？"), ["ＡＢＣ、", "ガ？"])
    }

    func testTokensOfAnotherText() {
        XCTAssertNil(restorePunctuation(["今天", "晚上"], in: "今天早上"))
        XCTAssertNil(restorePunctuation(["今天"], in: "今。天"))
        XCTAssertNil(restorePunctuation([], in: "。"))
        // Half-width kana are two characters here and one in the token: timed evenly instead.
        XCTAssertNil(restorePunctuation(["ガ"], in: "ｶﾞ"))
    }

    func testUnspaced() {
        XCTAssertTrue(isUnspaced("", language: "zh"))
        XCTAssertTrue(isUnspaced("我用 iPhone 拍了很多照片", language: "auto"))
        XCTAssertFalse(isUnspaced("오늘은 날씨가 좋아서", language: "auto"))
        XCTAssertFalse(isUnspaced("He said 你好 to me", language: "auto"))
        XCTAssertFalse(isUnspaced("東京", language: "en"))
    }
}
