ALTER TABLE projects
    ADD COLUMN name text CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
    ADD COLUMN icon text NOT NULL DEFAULT 'grid'
        CHECK (icon IN ('grid', 'cube', 'globe', 'rocket', 'database', 'lab'));
