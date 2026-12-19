// The functions of the api schema, as KyberAPI reads them. Generated: do not edit.
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export interface Api {
  add_todo: { args: { org: number; title: string; attachment?: string }; result: { id: string | null; owner: string | null; org: number | null; title: string | null; done: boolean | null; attachment: string | null }; live: false };
  join_org: { args: { org: number }; result: null; live: false };
  my_todos: { args: { }; result: { id: string; owner: string; org: number; title: string; done: boolean; attachment: string | null }[]; live: true };
  org_todos: { args: { org: number }; result: { id: string; title: string; done: boolean; attachment: string | null }[]; live: true };
}
