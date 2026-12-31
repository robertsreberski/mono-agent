import { Menu } from "@base-ui/react/menu";
import { type ReactNode, useId } from "react";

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
  children,
}: {
  readonly title: string;
  readonly menu: readonly ReplyFigureMenuItem[];
  readonly onExpand?: () => void;
  readonly children: ReactNode;
}) {
  const titleId = useId();
  return (
    <figure className="reply-figure" aria-labelledby={titleId}>
      {children}
      <figcaption className="reply-caption">
        <span className="reply-caption-title" id={titleId}>{title}</span>
        <span className="reply-caption-actions">
          {onExpand && (
            <button type="button" className="message-action" aria-label={`Expand ${title}`} onClick={onExpand}>
              <Icon name="expand" size={13} />
            </button>
          )}
          <Menu.Root>
            <Menu.Trigger type="button" className="message-action" aria-label={`More actions for ${title}`}>
              <Icon name="more" size={13} strokeWidth={2.8} />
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
        </span>
      </figcaption>
    </figure>
  );
}
