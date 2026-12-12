import CoreGraphics
import Foundation

// Prints the on-screen RimeCut window id and bounds as JSON for the WebDriver
// host. Fails loudly when Screen Recording is denied instead of returning a
// permission-degraded capture that would silently satisfy pixel assertions.
func fail(_ message: String) -> Never {
	FileHandle.standardError.write(Data((message + "\n").utf8))
	exit(2)
}

guard CGPreflightScreenCaptureAccess() else {
	fail("screen recording permission is not granted to the test host")
}

let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
guard let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
	fail("CGWindowListCopyWindowInfo returned no window list")
}

var chosen: [String: Any]?
var chosenArea = 0.0
for window in windows {
	guard (window[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
		let owner = window[kCGWindowOwnerName as String] as? String,
		owner.lowercased().contains("rimecut"),
		let bounds = window[kCGWindowBounds as String] as? NSDictionary,
		let width = (bounds["Width"] as? NSNumber)?.doubleValue,
		let height = (bounds["Height"] as? NSNumber)?.doubleValue,
		width > 100, height > 100 else { continue }
	let area = width * height
	if area > chosenArea {
		chosen = window
		chosenArea = area
	}
}

guard let window = chosen,
	let id = (window[kCGWindowNumber as String] as? NSNumber)?.intValue,
	let bounds = window[kCGWindowBounds as String] as? NSDictionary,
	let x = (bounds["X"] as? NSNumber)?.doubleValue,
	let y = (bounds["Y"] as? NSNumber)?.doubleValue,
	let width = (bounds["Width"] as? NSNumber)?.doubleValue,
	let height = (bounds["Height"] as? NSNumber)?.doubleValue else {
	fail("RimeCut window was not found in CGWindowList")
}

print("{\"id\":\(id),\"x\":\(x),\"y\":\(y),\"width\":\(width),\"height\":\(height)}")
