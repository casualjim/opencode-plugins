export type Notice = "info" | "warning" | "error";

export interface Interaction {
  readonly hasUI: boolean;
  readonly ui: {
    notify(text: string, kind: Notice): void;
    setStatus(key: string, text: string | undefined): void;
    copyText(text: string): void;
    select(title: string, choices: string[]): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
  };
}

export function selectUser(ctx: Interaction, title: string, choices: string[]) {
  return ctx.hasUI ? ctx.ui.select(title, choices) : Promise.resolve(undefined);
}

export function confirmUser(ctx: Interaction, title: string, message: string) {
  return ctx.hasUI ? ctx.ui.confirm(title, message) : Promise.resolve(false);
}
