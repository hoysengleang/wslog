/** Light or dark: follow the system, or a choice remembered in this browser. */
export type ThemeChoice = 'system' | 'light' | 'dark';

const THEME_KEY = 'wslog.theme';
const systemLight = window.matchMedia('(prefers-color-scheme: light)');

let choice: ThemeChoice = savedChoice();

function savedChoice(): ThemeChoice {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

function apply(): void {
  const theme = choice === 'system' ? (systemLight.matches ? 'light' : 'dark') : choice;
  document.documentElement.dataset.theme = theme;
}

/** Call once before the first render so the page never flashes the other theme. */
export function initTheme(): void {
  apply();
  systemLight.addEventListener('change', apply);
}

export function themeChoice(): ThemeChoice {
  return choice;
}

export function setThemeChoice(next: ThemeChoice): void {
  choice = next;
  try {
    if (next === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, next);
  } catch {
    // Storage blocked; the choice lasts until the page is reloaded.
  }
  apply();
}
