interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const SPECIAL: Record<string, KeyDef> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 };

export const ALLOWED_KEYS = [...Object.keys(SPECIAL), "a single printable character"];

/** Parses "Enter", "a", "Shift+Tab", "Control+A". Throws for anything else. */
export function parseKeyCombo(combo: string): { def: KeyDef; modifiers: number } {
  const parts = combo.split("+");
  const keyName = parts.pop() ?? "";
  let modifiers = 0;
  for (const m of parts) {
    const bit = MODIFIERS[m];
    if (bit === undefined) throw new Error(`unknown modifier "${m}"`);
    modifiers |= bit;
  }
  const special = SPECIAL[keyName];
  if (special) return { def: special, modifiers };
  if ([...keyName].length === 1) {
    const upper = keyName.toUpperCase();
    const isLetter = /[A-Z]/.test(upper);
    const isDigit = /[0-9]/.test(keyName);
    return {
      def: {
        key: keyName,
        code: isLetter ? `Key${upper}` : isDigit ? `Digit${keyName}` : "",
        keyCode: isLetter || isDigit ? upper.charCodeAt(0) : 0,
        // With Control/Meta held, the key is a shortcut and must not insert text.
        text: modifiers & (2 | 4) ? undefined : keyName,
      },
      modifiers,
    };
  }
  throw new Error(`unsupported key "${keyName}"`);
}
