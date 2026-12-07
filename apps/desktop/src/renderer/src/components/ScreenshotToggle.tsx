import { Button, Tooltip } from "@mantine/core";
import { IconCamera, IconCameraOff } from "@tabler/icons-react";
import { rememberScreenshots, useStore } from "../store";

/**
 * Screenshots switch in the composer, for the next new or continued chat. Off by default: evidence is then a text
 * record of the page (address, headings, visible text), which is much faster than capturing and masking images.
 * Fixed while a chat runs, since evidence capture is set up when a run starts.
 */
export function ScreenshotToggle({ disabled }: { disabled?: boolean }) {
  const on = useStore((s) => s.screenshots);
  const set = useStore((s) => s.set);
  const toggle = () => {
    set({ screenshots: !on });
    rememberScreenshots(!on);
  };
  return (
    <Tooltip
      label={
        on
          ? "Screenshots on: each piece of evidence is an image. Slower. Click to turn off."
          : "Screenshots off: evidence is a text record of the page. Faster. Click to turn on."
      }
      multiline
      w={260}
    >
      <Button
        size="compact-xs"
        variant="subtle"
        color={on ? "indigo" : "gray"}
        leftSection={on ? <IconCamera size={13} /> : <IconCameraOff size={13} />}
        aria-label={`Screenshots: ${on ? "on" : "off"}`}
        aria-pressed={on}
        data-testid="screenshots-toggle"
        disabled={disabled}
        onClick={toggle}
      >
        Screenshots
      </Button>
    </Tooltip>
  );
}
