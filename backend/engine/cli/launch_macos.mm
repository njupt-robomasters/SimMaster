#import <AppKit/AppKit.h>
#include "launch.hpp"

// This small agent, not the server, receives the Finder and URL Apple events.
// The adjacent engine retains the same relative runtime paths as the CLI.
static void startEngine(bool fromProtocol) {
    NSURL *directory = NSBundle.mainBundle.bundleURL.URLByDeletingLastPathComponent;
    NSTask *engine = [NSTask new];
    engine.executableURL = [directory URLByAppendingPathComponent:@"SimMaster.Engine" isDirectory:NO];
    engine.arguments = fromProtocol ? @[@"--protocol", [NSString stringWithUTF8String:sm::cli::launchUri]] : @[];
    engine.standardInput = engine.standardOutput = engine.standardError = NSFileHandle.fileHandleWithNullDevice;
    NSError *error = nil;
    if (![engine launchAndReturnError:&error]) NSLog(@"无法启动 SimMaster.Engine (%ld)", (long)error.code);
}

@interface SimMasterLauncher : NSObject <NSApplicationDelegate>
@property(nonatomic) BOOL receivedURLs;
@end

@implementation SimMasterLauncher
- (void)application:(NSApplication *)application openURLs:(NSArray<NSURL *> *)urls {
    self.receivedURLs = YES;
    if (urls.count != 1) return;
    NSString *uri = urls.firstObject.absoluteString;
    if (uri && sm::cli::isLaunchUri({uri.UTF8String, [uri lengthOfBytesUsingEncoding:NSUTF8StringEncoding]}))
        startEngine(true);
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    // A launch with malformed URLs must not fall through to the double-click
    // path. AppKit delivers the initial openURLs event before this notification.
    if (!self.receivedURLs && [notification.userInfo[NSApplicationLaunchIsDefaultLaunchKey] boolValue])
        startEngine(false);
    [NSApp terminate:nil];
}
@end

int main() {
    @autoreleasepool {
        // NSApplication's delegate is weak. Retain it for the full event loop.
        static SimMasterLauncher *delegate = [SimMasterLauncher new];
        NSApplication *app = NSApplication.sharedApplication;
        app.delegate = delegate;
        [app setActivationPolicy:NSApplicationActivationPolicyProhibited];
        [app run];
    }
    return 0;
}
