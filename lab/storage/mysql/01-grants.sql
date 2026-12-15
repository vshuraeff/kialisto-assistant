-- public fixtures for the isolated lab only
CREATE USER 'assistant'@'%' IDENTIFIED BY 'storage-lab-only';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_installation TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_private_usage TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_conversations TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_rules TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_skills TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_quickstarts TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_mcp_servers TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_chat_digest TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_usage_ledger TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_usage_hour TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_usage_gap TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_price_catalog TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_price_snapshot TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_price_override TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_price_settings TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_billing_sync TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_billing_cost TO 'assistant'@'%';
