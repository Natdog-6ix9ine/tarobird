export function bindCalculator(
  root: HTMLElement,
  options: {
    locale: string;
    writeResult(text: string): Promise<boolean>;
    keyboardTarget?: HTMLElement | Document;
  },
): { setLocale(locale: string): string; dispose(): void };
