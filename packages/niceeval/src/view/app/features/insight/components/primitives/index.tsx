import { Children, type ReactElement, type ReactNode } from "react";

import { cx } from "./shared.ts";

export interface LayoutProps {
  readonly children: ReactNode | undefined;
  readonly className: string | undefined;
}

export function Col({ children, className }: LayoutProps): ReactElement {
  return <div className={cx("niceeval-report", "niceeval-col", className)}>{Children.toArray(children)}</div>;
}

export function Grid({ children, className }: LayoutProps): ReactElement {
  const cells = Children.toArray(children);
  return (
    <div className="niceeval-report niceeval-grid-fit">
      <div className={cx("niceeval-report", "niceeval-grid", className)} data-cells={cells.length}>
        {cells.map((cell, index) => (
          <div className="niceeval-grid-cell" key={index}>
            {cell}
          </div>
        ))}
      </div>
    </div>
  );
}
