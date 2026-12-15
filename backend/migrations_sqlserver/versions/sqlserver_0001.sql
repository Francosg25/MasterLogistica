-- Baseline SQL Server schema for MasterLogistica. Use Alembic to apply it.
CREATE TABLE dbo.suppliers (
    code NVARCHAR(40) NOT NULL,
    legal_name NVARCHAR(250) NOT NULL,
    tax_id NVARCHAR(40) NULL,
    is_active BIT NOT NULL DEFAULT 1,
    id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    created_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    row_version INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT pk_suppliers PRIMARY KEY (id),
    CONSTRAINT uq_suppliers_code UNIQUE (code)
)
GO

CREATE TABLE dbo.users (
    entra_tenant_id UNIQUEIDENTIFIER NOT NULL,
    entra_object_id UNIQUEIDENTIFIER NOT NULL,
    email NVARCHAR(254) NOT NULL,
    display_name NVARCHAR(150) NOT NULL,
    role NVARCHAR(24) NOT NULL DEFAULT 'OPERATOR',
    is_active BIT NOT NULL DEFAULT 1,
    analyst_code INTEGER NULL,
    id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    created_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    row_version INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT pk_users PRIMARY KEY (id),
    CONSTRAINT uq_users_entra_identity UNIQUE (entra_tenant_id, entra_object_id),
    CONSTRAINT ck_users_role CHECK (role IN ('OPERATOR','FINANCE','MANAGER','SUPER_ADMIN')),
    CONSTRAINT ck_users_version CHECK (row_version > 0),
    CONSTRAINT ck_users_analyst_code CHECK (analyst_code IS NULL OR analyst_code BETWEEN 1 AND 9)
)
GO

CREATE UNIQUE INDEX uq_users_analyst_code ON dbo.users (analyst_code) WHERE analyst_code IS NOT NULL
GO

CREATE TABLE dbo.accounting_periods (
    period_month DATE NOT NULL,
    status NVARCHAR(12) NOT NULL DEFAULT 'OPEN',
    cutoff_at DATETIMEOFFSET NULL,
    closed_at DATETIMEOFFSET NULL,
    closed_by_id UNIQUEIDENTIFIER NULL,
    CONSTRAINT pk_accounting_periods PRIMARY KEY (period_month),
    CONSTRAINT ck_period_month_first_day CHECK (DAY(period_month) = 1),
    CONSTRAINT ck_period_status CHECK (status IN ('OPEN','CLOSING','CLOSED')),
    CONSTRAINT ck_period_cutoff CHECK (status = 'OPEN' OR cutoff_at IS NOT NULL),
    CONSTRAINT ck_period_closure CHECK ((status = 'CLOSED' AND closed_at IS NOT NULL AND closed_by_id IS NOT NULL AND cutoff_at IS NOT NULL) OR (status <> 'CLOSED' AND closed_at IS NULL AND closed_by_id IS NULL)),
    CONSTRAINT fk_accounting_periods_closed_by_id_users FOREIGN KEY(closed_by_id) REFERENCES dbo.users (id)
)
GO

CREATE TABLE dbo.master_pending_workbooks (
    owner_id UNIQUEIDENTIFIER NOT NULL,
    source_key NVARCHAR(64) NOT NULL,
    row_count INTEGER NOT NULL,
    snapshot NVARCHAR(max) NOT NULL,
    created_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    row_version INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT pk_master_pending_workbooks PRIMARY KEY (owner_id, source_key),
    CONSTRAINT fk_master_pending_workbooks_owner_id_users FOREIGN KEY(owner_id) REFERENCES dbo.users (id),
    CONSTRAINT ck_master_pending_workbooks_snapshot_json CHECK (ISJSON(snapshot) = 1)
)
GO

CREATE TABLE dbo.reference_counters (
    owner_id UNIQUEIDENTIFIER NOT NULL,
    last_value INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT pk_reference_counters PRIMARY KEY (owner_id),
    CONSTRAINT ck_reference_counter_positive CHECK (last_value >= 0),
    CONSTRAINT fk_reference_counters_owner_id_users FOREIGN KEY(owner_id) REFERENCES dbo.users (id)
)
GO

CREATE TABLE dbo.shipments (
    owner_id UNIQUEIDENTIFIER NOT NULL,
    parent_shipment_id UNIQUEIDENTIFIER NULL,
    movement_number INTEGER NULL,
    company_code NVARCHAR(32) NOT NULL,
    legacy_sec NVARCHAR(40) NULL,
    reference_raw NVARCHAR(160) NULL,
    reference_normalized NVARCHAR(160) NULL,
    normalization_version NVARCHAR(32) NULL,
    process_code NVARCHAR(2) NULL,
    operation_code NVARCHAR(100) NULL,
    reference_year INTEGER NULL,
    reference_sequence INTEGER NULL,
    department_code NVARCHAR(3) NULL,
    expedited_status NVARCHAR(12) NOT NULL DEFAULT 'NONE',
    pfa_approval_code NVARCHAR(40) NULL,
    transport_mode NVARCHAR(16) NULL,
    service_category NVARCHAR(16) NOT NULL DEFAULT 'FREIGHT',
    direction NVARCHAR(1) NOT NULL,
    status NVARCHAR(100) NOT NULL DEFAULT 'DRAFT',
    ship_date DATE NULL,
    eta DATE NULL,
    delivery_date DATE NULL,
    sender NVARCHAR(250) NULL,
    origin NVARCHAR(150) NULL,
    consignee NVARCHAR(250) NULL,
    destination NVARCHAR(150) NULL,
    carrier_broker_id UNIQUEIDENTIFIER NULL,
    shipping_line_id UNIQUEIDENTIFIER NULL,
    carrier_broker_name NVARCHAR(250) NULL,
    shipping_line_name NVARCHAR(250) NULL,
    plant_code NVARCHAR(32) NULL,
    business_unit NVARCHAR(32) NULL,
    scs_security_status NVARCHAR(64) NULL,
    damaged_material BIT NULL,
    comments NVARCHAR(max) NULL,
    master_data NVARCHAR(max) NOT NULL DEFAULT '{}',
    arrival_port NVARCHAR(150) NULL,
    vessel NVARCHAR(150) NULL,
    etd_origin_port DATE NULL,
    actual_departure_port DATE NULL,
    eta_arrival_port DATE NULL,
    actual_arrival_port DATE NULL,
    customs_appointment DATETIMEOFFSET NULL,
    haulage_type NVARCHAR(80) NULL,
    weight_kg NUMERIC(18, 4) NULL,
    package_count INTEGER NULL,
    piece_count INTEGER NULL,
    export_invoice_reference NVARCHAR(160) NULL,
    source_metadata NVARCHAR(max) NOT NULL DEFAULT '{}',
    id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    created_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    row_version INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT pk_shipments PRIMARY KEY (id),
    CONSTRAINT ck_shipment_mode CHECK (transport_mode IS NULL OR transport_mode IN ('AIR','SEA','LAND','MULTIMODAL')),
    CONSTRAINT ck_shipment_service CHECK (service_category IN ('FREIGHT','COURIER','COMPLIANCE')),
    CONSTRAINT ck_shipment_direction CHECK (direction IN ('I','O','N')),
    CONSTRAINT ck_shipment_reference CHECK (reference_normalized IS NULL OR (reference_raw IS NOT NULL AND normalization_version IS NOT NULL AND LEN(TRIM(reference_normalized)) > 0)),
    CONSTRAINT ck_shipment_packages CHECK (package_count IS NULL OR package_count >= 0),
    CONSTRAINT ck_shipment_pieces CHECK (piece_count IS NULL OR piece_count >= 0),
    CONSTRAINT ck_shipment_weight CHECK ((weight_kg >= 0)),
    CONSTRAINT ck_shipment_version CHECK (row_version > 0),
    CONSTRAINT ck_shipment_parent CHECK ((parent_shipment_id IS NULL AND movement_number IS NULL) OR (parent_shipment_id IS NOT NULL AND movement_number IS NOT NULL AND movement_number > 0 AND movement_number <= 999999999 AND parent_shipment_id <> id)),
    CONSTRAINT ck_shipment_process CHECK (process_code IS NULL OR process_code IN ('RM','AF','FG','DR','CR','FA')),
    CONSTRAINT ck_shipment_department CHECK (department_code IS NULL OR department_code IN ('PRJ','MAT','QUA','MAI','HUM','FIX','RAW','CTM','SCR')),
    CONSTRAINT ck_shipment_reference_year CHECK (reference_year IS NULL OR reference_year BETWEEN 2000 AND 2099),
    CONSTRAINT ck_shipment_sequence CHECK (reference_sequence IS NULL OR reference_sequence > 0),
    CONSTRAINT ck_shipment_expedited CHECK (expedited_status IN ('NONE','PENDING','APPROVED')),
    CONSTRAINT ck_shipment_pfa_code CHECK ((expedited_status = 'APPROVED' AND pfa_approval_code IS NOT NULL) OR (expedited_status <> 'APPROVED' AND pfa_approval_code IS NULL)),
    CONSTRAINT fk_shipments_owner_id_users FOREIGN KEY(owner_id) REFERENCES dbo.users (id),
    CONSTRAINT fk_shipments_parent_shipment_id_shipments FOREIGN KEY(parent_shipment_id) REFERENCES dbo.shipments (id),
    CONSTRAINT fk_shipments_carrier_broker_id_suppliers FOREIGN KEY(carrier_broker_id) REFERENCES dbo.suppliers (id),
    CONSTRAINT fk_shipments_shipping_line_id_suppliers FOREIGN KEY(shipping_line_id) REFERENCES dbo.suppliers (id),
    CONSTRAINT ck_shipments_master_data_json CHECK (ISJSON(master_data) = 1),
    CONSTRAINT ck_shipments_source_metadata_json CHECK (ISJSON(source_metadata) = 1)
)
GO

CREATE INDEX ix_shipments_company_reference ON dbo.shipments (company_code, reference_normalized)
GO

CREATE INDEX ix_shipments_owner_ship_date ON dbo.shipments (owner_id, ship_date)
GO

CREATE UNIQUE INDEX uq_shipment_movement ON dbo.shipments (parent_shipment_id, movement_number) WHERE parent_shipment_id IS NOT NULL AND movement_number IS NOT NULL
GO

CREATE UNIQUE INDEX uq_shipments_reference_normalized ON dbo.shipments (reference_normalized) WHERE reference_normalized IS NOT NULL
GO

CREATE TABLE dbo.invoices (
    supplier_id UNIQUEIDENTIFIER NOT NULL,
    company_code NVARCHAR(32) NOT NULL,
    invoice_number_raw NVARCHAR(120) NOT NULL,
    invoice_number_normalized NVARCHAR(120) NOT NULL,
    normalization_version NVARCHAR(32) NOT NULL,
    issue_date DATE NOT NULL,
    received_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    accounting_period DATE NULL,
    currency NVARCHAR(3) NOT NULL,
    net_amount NUMERIC(18, 4) NOT NULL,
    tax_amount NUMERIC(18, 4) NOT NULL,
    gross_amount AS (CONVERT(decimal(18,4), net_amount + tax_amount)) PERSISTED NOT NULL,
    status NVARCHAR(24) NOT NULL DEFAULT 'RECEIVED',
    uploaded_by_id UNIQUEIDENTIFIER NOT NULL,
    document_location NVARCHAR(max) NULL,
    document_sha256 NVARCHAR(64) NULL,
    source_data NVARCHAR(max) NOT NULL DEFAULT '{}',
    id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    created_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    row_version INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT pk_invoices PRIMARY KEY (id),
    CONSTRAINT uq_supplier_invoice UNIQUE (company_code, supplier_id, invoice_number_normalized),
    CONSTRAINT ck_invoice_number CHECK (LEN(TRIM(invoice_number_normalized)) > 0),
    CONSTRAINT ck_invoice_currency CHECK (currency IN ('USD','MXN')),
    CONSTRAINT ck_invoice_status CHECK (status IN ('RECEIVED','UNDER_REVIEW','APPROVED','REJECTED','CANCELLED')),
    CONSTRAINT ck_invoice_amounts CHECK ((net_amount >= 0) AND (tax_amount >= 0)),
    CONSTRAINT ck_invoice_version CHECK (row_version > 0),
    CONSTRAINT fk_invoices_supplier_id_suppliers FOREIGN KEY(supplier_id) REFERENCES dbo.suppliers (id),
    CONSTRAINT fk_invoices_accounting_period_accounting_periods FOREIGN KEY(accounting_period) REFERENCES dbo.accounting_periods (period_month),
    CONSTRAINT fk_invoices_uploaded_by_id_users FOREIGN KEY(uploaded_by_id) REFERENCES dbo.users (id),
    CONSTRAINT ck_invoices_source_data_json CHECK (ISJSON(source_data) = 1)
)
GO

CREATE INDEX ix_invoices_hash ON dbo.invoices (document_sha256)
GO

CREATE INDEX ix_invoices_supplier_received ON dbo.invoices (supplier_id, received_at)
GO

CREATE TABLE dbo.provisions (
    shipment_id UNIQUEIDENTIFIER NOT NULL,
    supplier_id UNIQUEIDENTIFIER NOT NULL,
    charge_code NVARCHAR(40) NOT NULL,
    line_no INTEGER NOT NULL,
    provision_date DATE NULL,
    month_accrued DATE NOT NULL,
    status NVARCHAR(24) NOT NULL DEFAULT 'DRAFT',
    amount NUMERIC(18, 4) NULL,
    extra_charges NUMERIC(18, 4) NULL,
    currency NVARCHAR(3) NULL,
    total_amount AS (CONVERT(decimal(18,4), amount + extra_charges)) PERSISTED,
    usd_standard_cost NUMERIC(18, 4) NULL,
    fx_rate_to_usd NUMERIC(20, 10) NULL,
    fx_rate_date DATE NULL,
    fx_rate_source NVARCHAR(100) NULL,
    total_usd AS (CONVERT(decimal(18,4), (amount + extra_charges) * fx_rate_to_usd)) PERSISTED,
    approved_at DATETIMEOFFSET NULL,
    approved_by_id UNIQUEIDENTIFIER NULL,
    terminal_at DATETIMEOFFSET NULL,
    terminal_period DATE NULL,
    terminal_by_id UNIQUEIDENTIFIER NULL,
    terminal_reason NVARCHAR(max) NULL,
    id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    created_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    row_version INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT pk_provisions PRIMARY KEY (id),
    CONSTRAINT uq_provision_cost_line UNIQUE (shipment_id, supplier_id, charge_code, line_no),
    CONSTRAINT ck_provision_line CHECK (line_no > 0),
    CONSTRAINT ck_provision_origin_month CHECK (DAY(month_accrued) = 1),
    CONSTRAINT ck_provision_status CHECK (status IN ('DRAFT','OPEN','PARTIALLY_MATCHED','CLOSED','CANCELLED')),
    CONSTRAINT ck_provision_currency CHECK (currency IS NULL OR currency IN ('USD','MXN')),
    CONSTRAINT ck_provision_amounts CHECK ((amount >= 0) AND (extra_charges >= 0) AND (usd_standard_cost >= 0)),
    CONSTRAINT ck_provision_activation CHECK (status IN ('DRAFT','CANCELLED') OR (amount IS NOT NULL AND extra_charges IS NOT NULL AND currency IS NOT NULL AND approved_at IS NOT NULL AND approved_by_id IS NOT NULL)),
    CONSTRAINT ck_provision_fx CHECK ((fx_rate_to_usd IS NULL AND fx_rate_date IS NULL AND fx_rate_source IS NULL) OR (fx_rate_to_usd IS NOT NULL AND fx_rate_to_usd > 0 AND fx_rate_date IS NOT NULL AND fx_rate_source IS NOT NULL)),
    CONSTRAINT ck_provision_usd_rate CHECK (currency <> 'USD' OR fx_rate_to_usd IS NULL OR fx_rate_to_usd = 1),
    CONSTRAINT ck_provision_terminal CHECK ((status IN ('CLOSED','CANCELLED') AND terminal_at IS NOT NULL AND terminal_period IS NOT NULL AND terminal_by_id IS NOT NULL AND terminal_reason IS NOT NULL) OR (status NOT IN ('CLOSED','CANCELLED') AND terminal_at IS NULL AND terminal_period IS NULL AND terminal_by_id IS NULL AND terminal_reason IS NULL)),
    CONSTRAINT ck_provision_terminal_month CHECK (terminal_period IS NULL OR terminal_period >= month_accrued),
    CONSTRAINT ck_provision_version CHECK (row_version > 0),
    CONSTRAINT fk_provisions_shipment_id_shipments FOREIGN KEY(shipment_id) REFERENCES dbo.shipments (id),
    CONSTRAINT fk_provisions_supplier_id_suppliers FOREIGN KEY(supplier_id) REFERENCES dbo.suppliers (id),
    CONSTRAINT fk_provisions_month_accrued_accounting_periods FOREIGN KEY(month_accrued) REFERENCES dbo.accounting_periods (period_month),
    CONSTRAINT fk_provisions_approved_by_id_users FOREIGN KEY(approved_by_id) REFERENCES dbo.users (id),
    CONSTRAINT fk_provisions_terminal_period_accounting_periods FOREIGN KEY(terminal_period) REFERENCES dbo.accounting_periods (period_month),
    CONSTRAINT fk_provisions_terminal_by_id_users FOREIGN KEY(terminal_by_id) REFERENCES dbo.users (id)
)
GO

CREATE INDEX ix_provisions_pending ON dbo.provisions (status, month_accrued, shipment_id)
GO

CREATE TABLE dbo.shipment_identifiers (
    shipment_id UNIQUEIDENTIFIER NOT NULL,
    kind NVARCHAR(20) NOT NULL,
    raw_value NVARCHAR(200) NOT NULL,
    normalized_value NVARCHAR(200) NOT NULL,
    normalization_version NVARCHAR(32) NOT NULL,
    id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    CONSTRAINT pk_shipment_identifiers PRIMARY KEY (id),
    CONSTRAINT ck_shipment_identifier_kind CHECK (kind IN ('REFERENCE','AWB','BL','CONTAINER','PEDIMENTO','TRACKING')),
    CONSTRAINT ck_shipment_identifier_value CHECK (LEN(TRIM(normalized_value)) > 0),
    CONSTRAINT uq_shipment_identifier UNIQUE (shipment_id, kind, normalized_value),
    CONSTRAINT fk_shipment_identifiers_shipment_id_shipments FOREIGN KEY(shipment_id) REFERENCES dbo.shipments (id)
)
GO

CREATE INDEX ix_shipment_identifiers_lookup ON dbo.shipment_identifiers (kind, normalized_value)
GO

CREATE TABLE dbo.invoice_lines (
    invoice_id UNIQUEIDENTIFIER NOT NULL,
    shipment_id UNIQUEIDENTIFIER NULL,
    line_no INTEGER NOT NULL,
    charge_code NVARCHAR(40) NULL,
    description NVARCHAR(max) NULL,
    net_amount NUMERIC(18, 4) NOT NULL,
    tax_amount NUMERIC(18, 4) NOT NULL,
    id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    CONSTRAINT pk_invoice_lines PRIMARY KEY (id),
    CONSTRAINT uq_invoice_line UNIQUE (invoice_id, line_no),
    CONSTRAINT ck_invoice_line_number CHECK (line_no > 0),
    CONSTRAINT ck_invoice_line_amounts CHECK ((net_amount >= 0) AND (tax_amount >= 0)),
    CONSTRAINT fk_invoice_lines_invoice_id_invoices FOREIGN KEY(invoice_id) REFERENCES dbo.invoices (id),
    CONSTRAINT fk_invoice_lines_shipment_id_shipments FOREIGN KEY(shipment_id) REFERENCES dbo.shipments (id)
)
GO

CREATE INDEX ix_invoice_lines_shipment_id ON dbo.invoice_lines (shipment_id)
GO

CREATE TABLE dbo.provision_periods (
    provision_id UNIQUEIDENTIFIER NOT NULL,
    period_month DATE NOT NULL,
    opening_amount NUMERIC(18, 4) NOT NULL,
    new_amount NUMERIC(18, 4) NOT NULL,
    released_amount NUMERIC(18, 4) NOT NULL,
    adjustment_amount NUMERIC(18, 4) NOT NULL,
    closing_amount AS (CONVERT(decimal(18,4), opening_amount + new_amount + adjustment_amount - released_amount)) PERSISTED NOT NULL,
    currency NVARCHAR(3) NOT NULL,
    closing_status NVARCHAR(24) NOT NULL,
    closing_fx_rate_to_usd NUMERIC(20, 10) NULL,
    fx_evidence NVARCHAR(max) NOT NULL DEFAULT '{}',
    generated_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    rule_version NVARCHAR(40) NOT NULL,
    provision_row_version INTEGER NOT NULL,
    CONSTRAINT pk_provision_periods PRIMARY KEY (provision_id, period_month),
    CONSTRAINT ck_snapshot_currency CHECK (currency IN ('USD','MXN')),
    CONSTRAINT ck_snapshot_status CHECK (closing_status IN ('OPEN','PARTIALLY_MATCHED','CLOSED','CANCELLED')),
    CONSTRAINT ck_snapshot_balance CHECK (opening_amount >= 0 AND new_amount >= 0 AND closing_amount >= 0),
    CONSTRAINT ck_snapshot_terminal_balance CHECK (closing_status NOT IN ('CLOSED','CANCELLED') OR closing_amount = 0),
    CONSTRAINT ck_snapshot_fx CHECK (closing_fx_rate_to_usd IS NULL OR (closing_fx_rate_to_usd > 0)),
    CONSTRAINT ck_snapshot_version CHECK (provision_row_version > 0),
    CONSTRAINT fk_provision_periods_provision_id_provisions FOREIGN KEY(provision_id) REFERENCES dbo.provisions (id),
    CONSTRAINT fk_provision_periods_period_month_accounting_periods FOREIGN KEY(period_month) REFERENCES dbo.accounting_periods (period_month),
    CONSTRAINT ck_provision_periods_fx_evidence_json CHECK (ISJSON(fx_evidence) = 1)
)
GO

CREATE INDEX ix_provision_periods_month ON dbo.provision_periods (period_month)
GO

CREATE TABLE dbo.invoice_line_identifiers (
    invoice_line_id UNIQUEIDENTIFIER NOT NULL,
    kind NVARCHAR(20) NOT NULL,
    raw_value NVARCHAR(200) NOT NULL,
    normalized_value NVARCHAR(200) NOT NULL,
    normalization_version NVARCHAR(32) NOT NULL,
    id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    CONSTRAINT pk_invoice_line_identifiers PRIMARY KEY (id),
    CONSTRAINT ck_invoice_identifier_kind CHECK (kind IN ('REFERENCE','AWB','BL','CONTAINER','PEDIMENTO','TRACKING')),
    CONSTRAINT ck_invoice_identifier_value CHECK (LEN(TRIM(normalized_value)) > 0),
    CONSTRAINT uq_invoice_identifier UNIQUE (invoice_line_id, kind, normalized_value),
    CONSTRAINT fk_invoice_line_identifiers_invoice_line_id_invoice_lines FOREIGN KEY(invoice_line_id) REFERENCES dbo.invoice_lines (id)
)
GO

CREATE INDEX ix_invoice_identifiers_lookup ON dbo.invoice_line_identifiers (kind, normalized_value)
GO

CREATE TABLE dbo.reconciliation_allocations (
    provision_id UNIQUEIDENTIFIER NOT NULL,
    invoice_line_id UNIQUEIDENTIFIER NOT NULL,
    entry_type NVARCHAR(12) NOT NULL,
    reverses_allocation_id UNIQUEIDENTIFIER NULL,
    period_month DATE NOT NULL,
    provision_release_amount NUMERIC(18, 4) NOT NULL,
    invoice_allocated_amount NUMERIC(18, 4) NOT NULL,
    provision_fx_rate_to_usd NUMERIC(20, 10) NULL,
    invoice_fx_rate_to_usd NUMERIC(20, 10) NULL,
    fx_evidence NVARCHAR(max) NOT NULL DEFAULT '{}',
    expected_usd AS (CONVERT(decimal(18,4), provision_release_amount * provision_fx_rate_to_usd)) PERSISTED,
    actual_usd AS (CONVERT(decimal(18,4), invoice_allocated_amount * invoice_fx_rate_to_usd)) PERSISTED,
    variance_usd AS (CONVERT(decimal(18,4), invoice_allocated_amount * invoice_fx_rate_to_usd - provision_release_amount * provision_fx_rate_to_usd)) PERSISTED,
    decision NVARCHAR(8) NOT NULL,
    decision_reason NVARCHAR(max) NULL,
    rule_version NVARCHAR(40) NOT NULL,
    accepted_by_id UNIQUEIDENTIFIER NOT NULL,
    accepted_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    idempotency_key NVARCHAR(160) NOT NULL,
    id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    CONSTRAINT pk_reconciliation_allocations PRIMARY KEY (id),
    CONSTRAINT ck_allocation_entry_type CHECK (entry_type IN ('MATCH','REVERSAL')),
    CONSTRAINT ck_allocation_sign CHECK ((entry_type = 'MATCH' AND provision_release_amount > 0 AND invoice_allocated_amount > 0 AND reverses_allocation_id IS NULL) OR (entry_type = 'REVERSAL' AND provision_release_amount < 0 AND invoice_allocated_amount < 0 AND reverses_allocation_id IS NOT NULL)),
    CONSTRAINT ck_allocation_reversal_target CHECK (reverses_allocation_id IS NULL OR reverses_allocation_id <> id),
    CONSTRAINT ck_allocation_decision CHECK (decision IN ('GREEN','YELLOW','RED')),
    CONSTRAINT ck_allocation_reason CHECK (decision = 'GREEN' OR (decision_reason IS NOT NULL AND LEN(TRIM(decision_reason)) > 0)),
    CONSTRAINT ck_allocation_provision_fx CHECK (provision_fx_rate_to_usd IS NULL OR (provision_fx_rate_to_usd > 0)),
    CONSTRAINT ck_allocation_invoice_fx CHECK (invoice_fx_rate_to_usd IS NULL OR (invoice_fx_rate_to_usd > 0)),
    CONSTRAINT fk_reconciliation_allocations_provision_id_provisions FOREIGN KEY(provision_id) REFERENCES dbo.provisions (id),
    CONSTRAINT fk_reconciliation_allocations_invoice_line_id_invoice_lines FOREIGN KEY(invoice_line_id) REFERENCES dbo.invoice_lines (id),
    CONSTRAINT fk_reconciliation_allocations_reverses_allocation_id_reconciliation_allocations FOREIGN KEY(reverses_allocation_id) REFERENCES dbo.reconciliation_allocations (id),
    CONSTRAINT fk_reconciliation_allocations_period_month_accounting_periods FOREIGN KEY(period_month) REFERENCES dbo.accounting_periods (period_month),
    CONSTRAINT fk_reconciliation_allocations_accepted_by_id_users FOREIGN KEY(accepted_by_id) REFERENCES dbo.users (id),
    CONSTRAINT uq_reconciliation_allocations_idempotency_key UNIQUE (idempotency_key),
    CONSTRAINT ck_reconciliation_allocations_fx_evidence_json CHECK (ISJSON(fx_evidence) = 1)
)
GO

CREATE INDEX ix_reconciliation_allocations_invoice_line_id ON dbo.reconciliation_allocations (invoice_line_id)
GO

CREATE INDEX ix_reconciliation_allocations_period_month ON dbo.reconciliation_allocations (period_month)
GO

CREATE INDEX ix_reconciliation_allocations_provision_id ON dbo.reconciliation_allocations (provision_id)
GO

CREATE UNIQUE INDEX uq_reconciliation_allocations_reverses_allocation_id ON dbo.reconciliation_allocations (reverses_allocation_id) WHERE reverses_allocation_id IS NOT NULL
GO

CREATE TABLE dbo.reconciliation_logs (
    shipment_id UNIQUEIDENTIFIER NULL,
    provision_id UNIQUEIDENTIFIER NULL,
    invoice_id UNIQUEIDENTIFIER NULL,
    allocation_id UNIQUEIDENTIFIER NULL,
    actor_user_id UNIQUEIDENTIFIER NULL,
    service_actor NVARCHAR(100) NULL,
    event_type NVARCHAR(64) NOT NULL,
    occurred_at DATETIMEOFFSET NOT NULL DEFAULT SYSUTCDATETIME(),
    severity NVARCHAR(8) NULL,
    rule_version NVARCHAR(40) NULL,
    evidence NVARCHAR(max) NOT NULL DEFAULT '{}',
    before_values NVARCHAR(max) NULL,
    after_values NVARCHAR(max) NULL,
    request_id UNIQUEIDENTIFIER NULL,
    idempotency_key NVARCHAR(160) NULL,
    id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
    CONSTRAINT pk_reconciliation_logs PRIMARY KEY (id),
    CONSTRAINT ck_log_actor CHECK ((actor_user_id IS NOT NULL AND service_actor IS NULL) OR (actor_user_id IS NULL AND service_actor IS NOT NULL AND LEN(TRIM(service_actor)) > 0)),
    CONSTRAINT ck_log_severity CHECK (severity IS NULL OR severity IN ('GREEN','YELLOW','RED')),
    CONSTRAINT fk_reconciliation_logs_shipment_id_shipments FOREIGN KEY(shipment_id) REFERENCES dbo.shipments (id),
    CONSTRAINT fk_reconciliation_logs_provision_id_provisions FOREIGN KEY(provision_id) REFERENCES dbo.provisions (id),
    CONSTRAINT fk_reconciliation_logs_invoice_id_invoices FOREIGN KEY(invoice_id) REFERENCES dbo.invoices (id),
    CONSTRAINT fk_reconciliation_logs_allocation_id_reconciliation_allocations FOREIGN KEY(allocation_id) REFERENCES dbo.reconciliation_allocations (id),
    CONSTRAINT fk_reconciliation_logs_actor_user_id_users FOREIGN KEY(actor_user_id) REFERENCES dbo.users (id),
    CONSTRAINT ck_reconciliation_logs_evidence_json CHECK (ISJSON(evidence) = 1),
    CONSTRAINT ck_reconciliation_logs_before_values_json CHECK (before_values IS NULL OR before_values = N'null' OR ISJSON(before_values) = 1),
    CONSTRAINT ck_reconciliation_logs_after_values_json CHECK (after_values IS NULL OR after_values = N'null' OR ISJSON(after_values) = 1)
)
GO

CREATE INDEX ix_logs_invoice_time ON dbo.reconciliation_logs (invoice_id, occurred_at)
GO

CREATE INDEX ix_logs_provision_time ON dbo.reconciliation_logs (provision_id, occurred_at)
GO

CREATE INDEX ix_logs_shipment_time ON dbo.reconciliation_logs (shipment_id, occurred_at)
GO

CREATE UNIQUE INDEX uq_reconciliation_logs_idempotency_key ON dbo.reconciliation_logs (idempotency_key) WHERE idempotency_key IS NOT NULL
GO

CREATE TRIGGER dbo.tr_reconciliation_logs_immutable ON dbo.reconciliation_logs
INSTEAD OF UPDATE, DELETE
AS
BEGIN
    THROW 51001, 'Financial and audit history is append-only.', 1;
END
GO

CREATE TRIGGER dbo.tr_reconciliation_allocations_immutable ON dbo.reconciliation_allocations
INSTEAD OF UPDATE, DELETE
AS
BEGIN
    THROW 51001, 'Financial and audit history is append-only.', 1;
END
