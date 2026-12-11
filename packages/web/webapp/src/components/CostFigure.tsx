import type { CostText } from "../usage";

/**
 * Draws a {@link CostText}. A floor such as `$2.48+` is hidden from assistive
 * technology and replaced by its spoken "at least $2.48" form, which is also the
 * hover title; an exact figure renders as plain text.
 */
export function CostFigure({ cost, className, title }: {
  readonly cost: CostText;
  readonly className?: string;
  /** Overrides the hover title, e.g. where the surface already explains its basis. */
  readonly title?: string;
}) {
  if (cost.text === cost.spoken) {
    return className === undefined && title === undefined
      ? <>{cost.text}</>
      : <span className={className} title={title}>{cost.text}</span>;
  }
  return (
    <span className={className} title={title ?? cost.spoken}>
      <span aria-hidden="true">{cost.text}</span>
      <span className="sr-only">{cost.spoken}</span>
    </span>
  );
}
