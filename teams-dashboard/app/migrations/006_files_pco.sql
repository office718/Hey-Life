-- Slides fetched from Planning Center Services: remember which attachment and version each file came from.
alter table files add column if not exists pco_id text;
alter table files add column if not exists pco_updated text;
alter table files add column if not exists source text not null default 'upload';
create unique index if not exists files_pco on files (pco_id) where pco_id is not null;
