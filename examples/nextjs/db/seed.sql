insert into crews values
  ('camera', 'Camera', 1), ('electric', 'Electric', 2), ('art', 'Art', 3), ('wardrobe', 'Wardrobe', 4), ('catering', 'Catering', 5);

insert into people values
  ('ines', 'Ines Okafor', 'First AD', true),
  ('theo', 'Theo Marsh', 'Camera operator', false),
  ('jonah', 'Jonah Reyes', 'Gaffer', false),
  ('priya', 'Priya Lindqvist', 'Art director', false),
  ('noor', 'Noor Castellan', 'Costume supervisor', false),
  ('mateo', 'Mateo Brandt', 'Caterer', false);

insert into members values
  ('camera', 'ines'), ('electric', 'ines'), ('art', 'ines'), ('wardrobe', 'ines'), ('catering', 'ines'),
  ('camera', 'theo'), ('electric', 'jonah'), ('camera', 'jonah'),
  ('art', 'priya'), ('wardrobe', 'priya'), ('wardrobe', 'noor'), ('catering', 'mateo');

insert into jobs (id, crew_id, title, status, rank, owner_id, urgent) values
  (gen_random_uuid(), 'camera',   'Swap to the 50 mm for the pier close-up', 'doing', 1, 'theo', true),
  (gen_random_uuid(), 'camera',   'Lay eight meters of dolly track on the slipway', 'todo', 2, 'theo', false),
  (gen_random_uuid(), 'camera',   'Charge the B-camera batteries', 'todo', 3, null, false),
  (gen_random_uuid(), 'camera',   'Clean the salt off the matte box', 'done', 1, 'theo', false),
  (gen_random_uuid(), 'electric', 'Rig the balloon light over the harbor wall', 'doing', 2, 'jonah', true),
  (gen_random_uuid(), 'electric', 'Run 60 m of cable to the boathouse', 'todo', 4, 'jonah', false),
  (gen_random_uuid(), 'electric', 'Test the rain machine on its own circuit', 'done', 2, 'jonah', false),
  (gen_random_uuid(), 'art',      'Age the ferry timetable by thirty years', 'doing', 3, 'priya', false),
  (gen_random_uuid(), 'art',      'Dress the ticket office for scene 42', 'todo', 5, 'priya', true),
  (gen_random_uuid(), 'art',      'Return the borrowed lobster pots', 'todo', 6, null, false),
  (gen_random_uuid(), 'wardrobe', 'Dry the captain''s coat before take one', 'doing', 4, 'noor', true),
  (gen_random_uuid(), 'wardrobe', 'Sew the third button back on', 'todo', 7, 'noor', false),
  (gen_random_uuid(), 'wardrobe', 'Label the extras'' oilskins', 'done', 3, 'priya', false),
  (gen_random_uuid(), 'catering', 'Move lunch to 13:30', 'todo', 8, 'mateo', false),
  (gen_random_uuid(), 'catering', 'Order soup for the night shoot', 'done', 4, 'mateo', false);

insert into notes (job_id, person_id, body, at)
select id, 'ines', 'Tide turns at 16:10. We need this before then.', now() - interval '16 minutes' from jobs where title like 'Rig the balloon%'
union all
select id, 'jonah', 'Two people on the tag lines and we are fine.', now() - interval '14 minutes' from jobs where title like 'Rig the balloon%';

-- The trigger logged every row above as added just now. Give the feed a morning instead.
truncate activity;
insert into activity (crew_id, person_id, verb, title, at) values
  ('catering', 'mateo', 'wrapped', 'Order soup for the night shoot', now() - interval '94 minutes'),
  ('electric', 'jonah', 'wrapped', 'Test the rain machine on its own circuit', now() - interval '71 minutes'),
  ('wardrobe', 'priya', 'wrapped', 'Label the extras'' oilskins', now() - interval '52 minutes'),
  ('art', 'priya', 'started', 'Age the ferry timetable by thirty years', now() - interval '40 minutes'),
  ('camera', 'theo', 'wrapped', 'Clean the salt off the matte box', now() - interval '33 minutes'),
  ('wardrobe', 'noor', 'started', 'Dry the captain''s coat before take one', now() - interval '21 minutes'),
  ('electric', 'ines', 'added', 'Rig the balloon light over the harbor wall', now() - interval '17 minutes'),
  ('electric', 'jonah', 'started', 'Rig the balloon light over the harbor wall', now() - interval '15 minutes'),
  ('catering', 'ines', 'added', 'Move lunch to 13:30', now() - interval '6 minutes');
