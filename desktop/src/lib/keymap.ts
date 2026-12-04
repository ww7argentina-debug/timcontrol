// Smart Mac <-> Windows/Ubuntu key mapping helper.
// When controlling Windows or Ubuntu from a MacBook:
//  - "cmd-to-ctrl" (default): Maps Command (MetaLeft/Right) -> ControlLeft/Right so Cmd+C/V/A/Z/F/W work naturally!
//  - "raw": Sends Command as Windows/Super key (MetaLeft/Right) as-is.

export type MacKeymapMode = 'cmd-to-ctrl' | 'raw';

export function mapKeyboardCode(code: string, isMacClient: boolean, mode: MacKeymapMode): string {
  if (!isMacClient || mode === 'raw') {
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
