import { Menu } from "@base-ui/react/menu";
import { type ReactNode, type RefObject, useId } from "react";

import { Icon, type IconName } from "./Icon";
import "./reply-figure.css";

export interface ReplyFigureMenuItem {
  readonly label: string;
  readonly icon: IconName;
  readonly onSelect: () => void;
}

/**
 * Something drawn in a reply, with its caption bar: the title, an optional
 * Expand button and a More menu. Diagrams and HTML visuals share it.
 *
 * The caption buttons are icons with spoken labels: the console's 10px button
 * text is below the 11px floor for text.
 */
export function ReplyFigure({
  title,
  menu,
  onExpand,
  expandRef,
  className,
  children,
}: {
  readonly title: string;
  readonly menu: readonly ReplyFigureMenuItem[];
  readonly onExpand?: () => void;
  /** Where focus returns when what Expand opened closes. */
  readonly expandRef?: RefObject<HTMLButtonElement | null>;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const titleId = useId();
  return (
    <figure className={className === undefined ? "reply-figure" : `reply-figure ${className}`} aria-labelledby={titleId}>
      {children}
      <figcaption className="reply-caption">
        <span className="reply-caption-title" id={titleId}>{title}</span>
        <span className="reply-caption-actions">
          {onExpand && (
            <button ref={expandRef} type="button" className="message-action" aria-label={`Expand ${title}`} onClick={onExpand}>
              <Icon name="expand" size={13} />
            </button>
          )}
          <ReplyFigureMenu title={title} menu={menu} />
        </span>
      </figcaption>
    </figure>
  );
}

/**
 * The More button and its menu, anchored to the button's right edge. Also in
 * the header of the Expand dialog.
 */
export function ReplyFigureMenu({
  title,
  menu,
  className = "message-action",
}: {
  readonly title: string;
  readonly menu: readonly ReplyFigureMenuItem[];
  readonly className?: string;
}) {
  return (
    <Menu.Root>
      <Menu.Trigger type="button" className={className} aria-label={`More actions for ${title}`}>
        <Icon name="more" size={className === "message-action" ? 13 : 17} strokeWidth={2.8} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="reply-figure-menu-positioner" side="bottom" align="end" sideOffset={4}>
          <Menu.Popup className="reply-figure-menu" aria-label={`Actions for ${title}`}>
            {menu.map((item) => (
              <Menu.Item key={item.label} className="reply-figure-menu-item" onClick={item.onSelect}>
                <Icon name={item.icon} size={14} />
                <span>{item.label}</span>
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
