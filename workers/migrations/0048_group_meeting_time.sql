-- When each congregation / small group meets, written for members and visitors
-- ("Sundays · 4:00pm"). The physical meeting point is already stored as
-- lat / lng / location_label; this is the time people need before they travel.
ALTER TABLE groups ADD COLUMN meeting_time TEXT NOT NULL DEFAULT '';
