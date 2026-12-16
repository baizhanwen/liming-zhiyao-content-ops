"use client";

import type { ComponentPropsWithRef, MouseEvent } from "react";
import { navigateWorkbench, workbenchLinkDestination } from "../lib/workbench-navigation";

export type WorkbenchLinkProps = Omit<ComponentPropsWithRef<"a">, "href"> & {
  href: string;
  replace?: boolean;
  scroll?: boolean;
  shallow?: boolean;
  moduleNavigation?: boolean;
  onNavigationStart?: () => void;
  onNavigationEnd?: () => void;
};

export function WorkbenchLink({ href, replace, scroll, shallow, moduleNavigation, onNavigationStart, onNavigationEnd, onClick, children, ...props }: WorkbenchLinkProps) {
  function openLink(event: MouseEvent<HTMLAnchorElement>) {
    onClick?.(event);
    const anchor = event.currentTarget;
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
      || anchor.hasAttribute("download") || anchor.target && anchor.target.toLowerCase() !== "_self") return;
    const current = new URL(window.location.href);
    const destination = workbenchLinkDestination(anchor.href, current);
    if (!destination) return;
    // Leave same-document fragment links to the browser when no alternate
    // history or scrolling behavior was requested.
    if (!replace && scroll !== false && destination.hash && destination.hash !== current.hash
      && destination.pathname === current.pathname && destination.search === current.search) return;
    event.preventDefault();
    navigateWorkbench(destination.href, { replace, scroll, shallow, moduleNavigation, onNavigationStart, onNavigationEnd });
  }

  return <a {...props} href={href} onClick={openLink}>{children}</a>;
}
