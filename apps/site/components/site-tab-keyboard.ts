import type { KeyboardEvent } from "react";

export function moveTabFocus(event: KeyboardEvent<HTMLElement | SVGElement>, index: number) {
  const tabs = event.currentTarget
    .closest('[role="tablist"]')
    ?.querySelectorAll<HTMLElement | SVGElement>('[role="tab"]');
  if (!tabs?.length) return;

  let target: number;
  switch (event.key) {
    case "ArrowRight":
      target = (index + 1) % tabs.length;
      break;
    case "ArrowLeft":
      target = (index - 1 + tabs.length) % tabs.length;
      break;
    case "Home":
      target = 0;
      break;
    case "End":
      target = tabs.length - 1;
      break;
    default:
      return;
  }

  event.preventDefault();
  tabs[target].focus();
  return target;
}
