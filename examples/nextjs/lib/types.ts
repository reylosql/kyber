export type Status = "todo" | "doing" | "done";

export type Person = { id: string; name: string; job: string; lead: boolean };
export type Crew = { id: string; name: string; open: number; total: number };
export type Member = { crew_id: string; person_id: string };
export type Job = {
  id: string;
  crew_id: string;
  title: string;
  status: Status;
  rank: number;
  owner_id: string | null;
  urgent: boolean;
};
export type Note = { id: string; person_id: string | null; body: string; at: Date };
export type Activity = {
  id: string;
  crew_id: string;
  person_id: string | null;
  verb: string;
  title: string;
  at: Date;
};
export type Presence = { tab_id: string; person_id: string; job_id: string | null };
