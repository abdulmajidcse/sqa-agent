import { Button, Code, Stack, Text } from "@mantine/core";
import { Component, type ReactNode } from "react";

/**
 * Catches render errors so a bug in one panel shows a message instead of unmounting the whole window (which leaves it
 * blank). `label` names the area in the message; Reload re-renders the children.
 */
export class ErrorBoundary extends Component<
  { children: ReactNode; label?: string },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(error: Error) {
    console.error(`render error${this.props.label ? ` in ${this.props.label}` : ""}:`, error);
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <Stack gap="xs" p="md" role="alert" data-testid="render-error">
        <Text size="sm" fw={600}>
          {this.props.label ? `${this.props.label} couldn't be shown` : "Something went wrong"}
        </Text>
        <Code block>{this.state.error.message}</Code>
        <div>
          <Button size="xs" variant="default" onClick={() => this.setState({ error: null })}>
            Try again
          </Button>
        </div>
      </Stack>
    );
  }
}
