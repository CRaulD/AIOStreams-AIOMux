import React from 'react';
import { SectionGroup } from './settings-card';

/**
 * A titled page section. It carries `data-group` so the configure page's table
 * of contents can list it, and gives its cards the group heading through
 * `SectionGroup` so nested cards do not repeat the same title.
 */
export function Group({
  title,
  id,
  children,
}: {
  title: string;
  id?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      id={id ?? `group-${title.toLowerCase().replace(/\W+/g, '-')}`}
      data-group={title}
      className="scroll-mt-36 space-y-5 border-t border-[--border] pt-8 first:border-t-0 first:pt-0"
    >
      <h2 className="text-lg font-semibold text-white">{title}</h2>
      <SectionGroup.Provider value={title}>{children}</SectionGroup.Provider>
    </div>
  );
}
