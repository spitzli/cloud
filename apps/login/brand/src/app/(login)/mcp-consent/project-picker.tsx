"use client";

import type { ProjectIcon } from "@/lib/server/mcp-delegation-bridge";
import {
  BeakerIcon, CheckIcon, CircleStackIcon, CubeIcon, GlobeAltIcon, RocketLaunchIcon, Squares2X2Icon,
} from "@heroicons/react/24/outline";
import { useState } from "react";

const icons = {
  grid: Squares2X2Icon, cube: CubeIcon, globe: GlobeAltIcon,
  rocket: RocketLaunchIcon, database: CircleStackIcon, lab: BeakerIcon,
} satisfies Record<ProjectIcon, typeof Squares2X2Icon>;

type Props = {
  projects: { id: string; name: string; icon: ProjectIcon }[];
  next?: string | null;
  heading: string;
  hint: string;
  unavailable: string;
  nextLabel: string;
  deny: string;
  allow: string;
};

export function ProjectPicker({ projects, next, heading, hint, unavailable, nextLabel, deny, allow }: Props) {
  const [selected, setSelected] = useState<string[]>([]);
  return (
    <>
      <fieldset className="spitzli-consent__projects">
        <legend>{heading}</legend>
        <p className="spitzli-consent__hint">{projects.length ? hint : unavailable}</p>
        {projects.length > 0 && <div className="spitzli-consent__options">
          {projects.map(({ id, name, icon }) => {
            const Icon = icons[icon];
            const checked = selected.includes(id);
            return (
              <label className="spitzli-project-option" key={id}>
                <input type="checkbox" name="project" form="mcp-allow" value={id} checked={checked}
                  disabled={!checked && selected.length >= 32}
                  onChange={event => {
                    if (event.target.checked) setSelected(items => [...items, id]);
                    else setSelected(items => items.filter(item => item !== id));
                  }} />
                <span className={`spitzli-project-option__icon spitzli-project-option__icon--${icon}`} aria-hidden="true">
                  <Icon />
                </span>
                <span className="spitzli-project-option__name">{name}</span>
                <span className="spitzli-project-option__check" aria-hidden="true"><CheckIcon /></span>
              </label>
            );
          })}
        </div>}
        {next && <a className="spitzli-consent__next" href={next}>{nextLabel}</a>}
      </fieldset>
      <div className="spitzli-consent__actions">
        <button form="mcp-deny" className="spitzli-consent__deny" type="submit">{deny}</button>
        <button form="mcp-allow" className="spitzli-primary" type="submit" disabled={!selected.length}>{allow}</button>
      </div>
    </>
  );
}
