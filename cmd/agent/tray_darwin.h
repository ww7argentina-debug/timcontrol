#ifndef WANGCONTROL_TRAY_DARWIN_H
#define WANGCONTROL_TRAY_DARWIN_H

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    char version[32];
    char device_name[128];
    char lan_summary[160];
    char relay_summary[160];
    char virtual_display[32]; // "auto", "off", "1920x1080", "2560x1440", "3840x2160"
    int  active_sessions;
    int  has_screen_perm;
    int  has_access_perm;
    int  online;
} wc_darwin_tray_status_t;

// Runs the AppKit NSApplication + NSStatusItem menu bar loop on the main OS thread (blocks until quit).
void wc_darwin_tray_run(void);
void wc_darwin_tray_stop(void);
void wc_darwin_tray_show_alert(const char *title, const char *message);

// Exported from Go (service_darwin.go)
extern void wcDarwinTrayGetStatus(wc_darwin_tray_status_t *out);
extern void wcDarwinTrayOpenScreenPerm(void);
extern void wcDarwinTrayOpenAccessPerm(void);
extern void wcDarwinTraySetVirtualDisplay(char *preset);
extern void wcDarwinTrayCopySecret(void);
extern int  wcDarwinTrayChangeSecret(char *newSecret);
extern void wcDarwinTrayWakeDisplay(void);
extern void wcDarwinTrayCheckUpgrade(void);
extern void wcDarwinTrayRestartService(void);
extern void wcDarwinTrayOpenLogs(void);
extern void wcDarwinTrayQuit(void);

#ifdef __cplusplus
}
#endif

#endif // WANGCONTROL_TRAY_DARWIN_H
