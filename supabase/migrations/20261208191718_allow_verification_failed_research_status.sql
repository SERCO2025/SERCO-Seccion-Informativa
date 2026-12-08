-- Keep verification failures in the private research dossier without publishing them.
-- Preserve every status already accepted by the existing constraint.
alter table private.article_research_records
  drop constraint article_research_records_research_status_check;

alter table private.article_research_records
  add constraint article_research_records_research_status_check
  check (research_status in ('completed', 'sources_only', 'legacy_report_only', 'verification_failed'));
