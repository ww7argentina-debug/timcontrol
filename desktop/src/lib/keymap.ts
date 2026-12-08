// Smart Mac <-> Windows / Ubuntu / macOS key mapping helper.
// - Controlling Windows or Ubuntu from a Mac:
//     "cmd-to-ctrl" (default): Maps Command (MetaLeft/Right) -> ControlLeft/Right.
//     "raw": Sends Command as Win/Super as-is.
// - Controlling a remote macOS host:
//     From Mac controller: "raw" (default) sends Command -> Command natively; "cmd-to-ctrl" maps Command -> Control.
//     From Windows controller: "cmd-to-ctrl" maps Control -> Command so Ctrl+C/V work as Cmd+C/V; "raw" sends Control as-is.

export type MacKeymapMode = 'cmd-to-ctrl' | 'raw';

export function mapKeyboardCode(
  code: string,
  isMacClient: boolean,
  mode: MacKeymapMode,
  isMacTarget = false
): string {
  if (mode === 'raw') {
    return code;
  }
  if (isMacTarget && !isMacClient) {
    switch (code) {
      case 'ControlLeft':
        return 'MetaLeft';
      case 'ControlRight':
        return 'MetaRight';
      default:
        return code;
    }
  }
  if (!isMacClient) {
    return code;
  }
  switch (code) {
    case 'MetaLeft':
      return 'ControlLeft';
    case 'MetaRight':
      return 'ControlRight';
    default:
      return code;
  }
}
