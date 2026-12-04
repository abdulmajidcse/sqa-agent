import { expect, type Page } from "@playwright/test";

/** Creates a project by name, the only thing the dialog asks for. */
export async function createProject(ui: Page, name = "Demo") {
  await ui.getByTestId("new-project").click();
  await ui.getByRole("dialog").getByLabel("Name").fill(name);
  await ui.getByRole("button", { name: "Create project" }).click();
  await expect(ui.getByRole("dialog")).toBeHidden();
}

/** Answers the agent's request for sign-in details through the form in the chat. */
export async function signIn(ui: Page, username = "qa.user@example.test", password = "Correct-Horse-9") {
  const form = ui.getByTestId("credentials-form");
  await expect(form).toBeVisible({ timeout: 60_000 });
  await form.getByLabel("Username or email").fill(username);
  await form.getByLabel("Password", { exact: true }).fill(password);
  await form.getByRole("button", { name: "Sign in" }).click();
  await expect(form).toBeHidden();
}

/** Picks a mode in the composer's mode menu. */
export async function chooseMode(ui: Page, label: "Auto" | "Accept changes" | "Ask first" | "Read-only") {
  await ui.getByTestId("mode-menu").click();
  await ui.getByRole("menuitem", { name: new RegExp(`^${label}`) }).click();
  await expect(ui.getByTestId("mode-menu")).toHaveText(label);
}
