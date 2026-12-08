#import "tray_darwin.h"

#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <stdlib.h>
#import <string.h>

@interface WCTrayController : NSObject <NSMenuDelegate>
@property (nonatomic, strong) NSStatusItem *statusItem;
@property (nonatomic, strong) NSMenu *menu;
@property (nonatomic, strong) NSTimer *refreshTimer;

@property (nonatomic, strong) NSMenuItem *headerItem;
@property (nonatomic, strong) NSMenuItem *netItem;
@property (nonatomic, strong) NSMenuItem *relayItem;
@property (nonatomic, strong) NSMenuItem *screenPermItem;
@property (nonatomic, strong) NSMenuItem *accessPermItem;
@property (nonatomic, strong) NSMenuItem *vdAutoItem;
@property (nonatomic, strong) NSMenuItem *vd1080Item;
@property (nonatomic, strong) NSMenuItem *vd2kItem;
@property (nonatomic, strong) NSMenuItem *vd4kItem;
@property (nonatomic, strong) NSMenuItem *vdOffItem;
@end

static WCTrayController *gTray = nil;

@implementation WCTrayController

- (void)setup {
    self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
    if (self.statusItem.button) {
        NSImage *img = nil;
        if (@available(macOS 11.0, *)) {
            img = [NSImage imageWithSystemSymbolName:@"desktopcomputer" accessibilityDescription:@"WANG Control"];
        }
        if (!img) {
            img = [[NSImage alloc] initWithSize:NSMakeSize(16, 16)];
            [img lockFocus];
            [[NSColor labelColor] setStroke];
            NSBezierPath *rect = [NSBezierPath bezierPathWithRoundedRect:NSMakeRect(1.5, 4.0, 13.0, 9.5) xRadius:2.0 yRadius:2.0];
            rect.lineWidth = 1.4;
            [rect stroke];
            NSBezierPath *stand = [NSBezierPath bezierPath];
            [stand moveToPoint:NSMakePoint(5.5, 2.0)];
            [stand lineToPoint:NSMakePoint(10.5, 2.0)];
            stand.lineWidth = 1.4;
            [stand stroke];
            [img unlockFocus];
        }
        [img setTemplate:YES];
        self.statusItem.button.image = img;
        self.statusItem.button.imagePosition = NSImageLeft;
        self.statusItem.button.toolTip = @"WANG Control 被控端";
    }

    self.menu = [[NSMenu alloc] initWithTitle:@"WANG Control"];
    self.menu.delegate = self;
    self.menu.autoenablesItems = NO;

    self.headerItem = [[NSMenuItem alloc] initWithTitle:@"WANG Control 被控端" action:nil keyEquivalent:@""];
    self.headerItem.enabled = NO;
    [self.menu addItem:self.headerItem];

    self.netItem = [[NSMenuItem alloc] initWithTitle:@"状态：启动中..." action:nil keyEquivalent:@""];
    self.netItem.enabled = NO;
    [self.menu addItem:self.netItem];

    self.relayItem = [[NSMenuItem alloc] initWithTitle:@"中转：检测中..." action:nil keyEquivalent:@""];
    self.relayItem.enabled = NO;
    [self.menu addItem:self.relayItem];

    [self.menu addItem:[NSMenuItem separatorItem]];

    self.screenPermItem = [[NSMenuItem alloc] initWithTitle:@"屏幕录制权限：检测中" action:@selector(onOpenScreenPerm:) keyEquivalent:@""];
    self.screenPermItem.target = self;
    [self.menu addItem:self.screenPermItem];

    self.accessPermItem = [[NSMenuItem alloc] initWithTitle:@"辅助功能权限：检测中" action:@selector(onOpenAccessPerm:) keyEquivalent:@""];
    self.accessPermItem.target = self;
    [self.menu addItem:self.accessPermItem];

    [self.menu addItem:[NSMenuItem separatorItem]];

    // Headless Mac mini Virtual Display submenu
    NSMenuItem *vdRoot = [[NSMenuItem alloc] initWithTitle:@"虚拟显示器（无屏 Mac mini）" action:nil keyEquivalent:@""];
    NSMenu *vdMenu = [[NSMenu alloc] initWithTitle:@"虚拟显示器"];
    self.vdAutoItem = [self makeVDItem:@"自动（无物理屏时启用 1080p HiDPI）" tag:0];
    self.vd1080Item = [self makeVDItem:@"强制开启 1920×1080 (HiDPI 1080p)" tag:1];
    self.vd2kItem   = [self makeVDItem:@"强制开启 2560×1440 (HiDPI 2K)" tag:2];
    self.vd4kItem   = [self makeVDItem:@"强制开启 3840×2160 (4K)" tag:3];
    self.vdOffItem  = [self makeVDItem:@"关闭（仅使用物理显示器）" tag:4];
    [vdMenu addItem:self.vdAutoItem];
    [vdMenu addItem:[NSMenuItem separatorItem]];
    [vdMenu addItem:self.vd1080Item];
    [vdMenu addItem:self.vd2kItem];
    [vdMenu addItem:self.vd4kItem];
    [vdMenu addItem:[NSMenuItem separatorItem]];
    [vdMenu addItem:self.vdOffItem];
    vdRoot.submenu = vdMenu;
    [self.menu addItem:vdRoot];

    [self.menu addItem:[NSMenuItem separatorItem]];

    NSMenuItem *copyItem = [[NSMenuItem alloc] initWithTitle:@"复制访问密钥" action:@selector(onCopySecret:) keyEquivalent:@""];
    copyItem.target = self;
    [self.menu addItem:copyItem];

    NSMenuItem *pwdItem = [[NSMenuItem alloc] initWithTitle:@"修改访问密码…" action:@selector(onChangeSecret:) keyEquivalent:@""];
    pwdItem.target = self;
    [self.menu addItem:pwdItem];

    NSMenuItem *wakeItem = [[NSMenuItem alloc] initWithTitle:@"唤醒显示器" action:@selector(onWakeDisplay:) keyEquivalent:@""];
    wakeItem.target = self;
    [self.menu addItem:wakeItem];

    [self.menu addItem:[NSMenuItem separatorItem]];

    NSMenuItem *upgItem = [[NSMenuItem alloc] initWithTitle:@"检查并升级到最新版" action:@selector(onCheckUpgrade:) keyEquivalent:@""];
    upgItem.target = self;
    [self.menu addItem:upgItem];

    NSMenuItem *restartItem = [[NSMenuItem alloc] initWithTitle:@"重启后台服务" action:@selector(onRestart:) keyEquivalent:@""];
    restartItem.target = self;
    [self.menu addItem:restartItem];

    NSMenuItem *logsItem = [[NSMenuItem alloc] initWithTitle:@"查看运行日志" action:@selector(onOpenLogs:) keyEquivalent:@""];
    logsItem.target = self;
    [self.menu addItem:logsItem];

    [self.menu addItem:[NSMenuItem separatorItem]];

    NSMenuItem *quitItem = [[NSMenuItem alloc] initWithTitle:@"停止并退出被控端" action:@selector(onQuit:) keyEquivalent:@""];
    quitItem.target = self;
    [self.menu addItem:quitItem];

    self.statusItem.menu = self.menu;

    [self refreshStatus];
    self.refreshTimer = [NSTimer scheduledTimerWithTimeInterval:2.0
                                                         target:self
                                                       selector:@selector(refreshStatus)
                                                       userInfo:nil
                                                        repeats:YES];
}

- (NSMenuItem *)makeVDItem:(NSString *)title tag:(NSInteger)tag {
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title action:@selector(onSelectVD:) keyEquivalent:@""];
    item.target = self;
    item.tag = tag;
    return item;
}

- (void)menuWillOpen:(NSMenu *)menu {
    (void)menu;
    [self refreshStatus];
}

- (void)refreshStatus {
    wc_darwin_tray_status_t st;
    memset(&st, 0, sizeof(st));
    wcDarwinTrayGetStatus(&st);

    NSString *ver = [NSString stringWithUTF8String:st.version];
    NSString *devName = [NSString stringWithUTF8String:st.device_name];
    NSString *lan = [NSString stringWithUTF8String:st.lan_summary];
    NSString *relay = [NSString stringWithUTF8String:st.relay_summary];
    NSString *vd = [[NSString stringWithUTF8String:st.virtual_display] lowercaseString];

    // Status dot color right beside the monochrome template icon
    NSColor *dotColor = [NSColor systemGrayColor];
    NSString *stateLabel = @"启动中";
    if (st.online) {
        if (!st.has_screen_perm || !st.has_access_perm) {
            dotColor = [NSColor systemOrangeColor];
            stateLabel = @"需授予系统权限";
        } else if (st.active_sessions > 0) {
            dotColor = [NSColor systemBlueColor];
            stateLabel = [NSString stringWithFormat:@"远程控制中 (%d)", st.active_sessions];
        } else {
            dotColor = [NSColor systemGreenColor];
            stateLabel = @"在线待机";
        }
    }

    if (self.statusItem.button) {
        NSAttributedString *dot = [[NSAttributedString alloc]
            initWithString:@" ●"
                attributes:@{
                    NSForegroundColorAttributeName: dotColor,
                    NSFontAttributeName: [NSFont systemFontOfSize:9.0]
                }];
        self.statusItem.button.attributedTitle = dot;
        self.statusItem.button.toolTip = [NSString stringWithFormat:@"WANG Control %@ · %@", ver, stateLabel];
    }

    self.headerItem.title = [NSString stringWithFormat:@"WANG Control %@ · %@", devName.length > 0 ? devName : @"macOS", ver];
    self.netItem.title = [NSString stringWithFormat:@"状态：%@ · %@", stateLabel, lan];
    self.relayItem.title = relay;

    if (st.has_screen_perm) {
        self.screenPermItem.title = @"✅ 屏幕录制权限：已授权";
    } else {
        self.screenPermItem.title = @"⚠️ 屏幕录制权限：未授权（点击授权）";
    }
    if (st.has_access_perm) {
        self.accessPermItem.title = @"✅ 辅助功能权限：已授权";
    } else {
        self.accessPermItem.title = @"⚠️ 辅助功能权限：未授权（点击授权）";
    }

    self.vdAutoItem.state = ([vd isEqualToString:@""] || [vd isEqualToString:@"auto"]) ? NSControlStateValueOn : NSControlStateValueOff;
    self.vd1080Item.state = [vd isEqualToString:@"1920x1080"] ? NSControlStateValueOn : NSControlStateValueOff;
    self.vd2kItem.state   = [vd isEqualToString:@"2560x1440"] ? NSControlStateValueOn : NSControlStateValueOff;
    self.vd4kItem.state   = [vd isEqualToString:@"3840x2160"] ? NSControlStateValueOn : NSControlStateValueOff;
    self.vdOffItem.state  = [vd isEqualToString:@"off"] ? NSControlStateValueOn : NSControlStateValueOff;
}

- (void)onOpenScreenPerm:(id)sender {
    (void)sender;
    wcDarwinTrayOpenScreenPerm();
}

- (void)onOpenAccessPerm:(id)sender {
    (void)sender;
    wcDarwinTrayOpenAccessPerm();
}

- (void)onSelectVD:(NSMenuItem *)sender {
    const char *preset = "auto";
    switch (sender.tag) {
        case 0: preset = "auto"; break;
        case 1: preset = "1920x1080"; break;
        case 2: preset = "2560x1440"; break;
        case 3: preset = "3840x2160"; break;
        case 4: preset = "off"; break;
    }
    char *copy = strdup(preset);
    if (copy) {
        wcDarwinTraySetVirtualDisplay(copy);
        free(copy);
    }
    [self refreshStatus];
}

- (void)onCopySecret:(id)sender {
    (void)sender;
    wcDarwinTrayCopySecret();
}

- (void)onChangeSecret:(id)sender {
    (void)sender;
    [NSApp activateIgnoringOtherApps:YES];
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"修改 WANG Control 访问密码";
    alert.informativeText = @"输入新的端到端加密访问密码（至少 4 位，保存后立即生效，无需重启服务）：";
    [alert addButtonWithTitle:@"保存"];
    [alert addButtonWithTitle:@"取消"];

    NSSecureTextField *field = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(0, 0, 260, 24)];
    field.placeholderString = @"输入新密码";
    alert.accessoryView = field;
    [alert.window setInitialFirstResponder:field];

    NSModalResponse resp = [alert runModal];
    if (resp == NSAlertFirstButtonReturn) {
        NSString *val = [field.stringValue stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if (val.length < 4) {
            wc_darwin_tray_show_alert("密码过短", "访问密码至少需要 4 个字符。");
            return;
        }
        char *copy = strdup([val UTF8String]);
        if (copy) {
            int ok = wcDarwinTrayChangeSecret(copy);
            free(copy);
            if (ok == 0) {
                wc_darwin_tray_show_alert("密码已更新", "新访问密码已保存并立即生效。");
            } else {
                wc_darwin_tray_show_alert("保存失败", "无法写入配置文件，请检查目录权限。");
            }
        }
    }
}

- (void)onWakeDisplay:(id)sender {
    (void)sender;
    wcDarwinTrayWakeDisplay();
}

- (void)onCheckUpgrade:(id)sender {
    (void)sender;
    wcDarwinTrayCheckUpgrade();
}

- (void)onRestart:(id)sender {
    (void)sender;
    wcDarwinTrayRestartService();
}

- (void)onOpenLogs:(id)sender {
    (void)sender;
    wcDarwinTrayOpenLogs();
}

- (void)onQuit:(id)sender {
    (void)sender;
    wcDarwinTrayQuit();
}

@end

void wc_darwin_tray_run(void) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        gTray = [[WCTrayController alloc] init];
        [gTray setup];
        [app run];
    }
}

void wc_darwin_tray_stop(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (gTray && gTray.refreshTimer) {
            [gTray.refreshTimer invalidate];
            gTray.refreshTimer = nil;
        }
        [NSApp terminate:nil];
    });
}

void wc_darwin_tray_show_alert(const char *title, const char *message) {
    NSString *t = title ? [NSString stringWithUTF8String:title] : @"WANG Control";
    NSString *m = message ? [NSString stringWithUTF8String:message] : @"";
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp activateIgnoringOtherApps:YES];
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = t;
        alert.informativeText = m;
        [alert addButtonWithTitle:@"好的"];
        [alert runModal];
    });
}
