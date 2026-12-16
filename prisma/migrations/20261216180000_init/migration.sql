-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('admin', 'editor');

-- CreateEnum
CREATE TYPE "AccessType" AS ENUM ('api', 'scraping', 'file_download');

-- CreateEnum
CREATE TYPE "RunStatus" AS ENUM ('running', 'success', 'failed', 'suspicious');

-- CreateEnum
CREATE TYPE "ChangeType" AS ENUM ('created', 'updated', 'removed_from_source');

-- CreateEnum
CREATE TYPE "AgencyKind" AS ENUM ('prefeitura', 'camara', 'autarquia', 'fundacao');

-- CreateEnum
CREATE TYPE "ContractStatus" AS ENUM ('active', 'finished', 'cancelled', 'suspended');

-- CreateEnum
CREATE TYPE "FiscalReportType" AS ENUM ('rreo', 'rgf', 'dca');

-- CreateEnum
CREATE TYPE "FiscalCategory" AS ENUM ('revenue', 'expense', 'personnel', 'debt', 'other');

-- CreateEnum
CREATE TYPE "ExpenseStage" AS ENUM ('budgeted', 'committed', 'liquidated', 'paid', 'not_applicable');

-- CreateEnum
CREATE TYPE "EmploymentBond" AS ENUM ('efetivo', 'comissionado', 'contratado', 'eletivo', 'estagiario', 'aposentado', 'pensionista', 'outro');

-- CreateEnum
CREATE TYPE "GazetteActType" AS ENUM ('decree', 'ordinance', 'appointment', 'dismissal', 'contract_extract', 'bid_notice', 'law', 'other');

-- CreateEnum
CREATE TYPE "BillStatus" AS ENUM ('filed', 'in_committee', 'approved', 'rejected', 'withdrawn', 'sanctioned', 'vetoed');

-- CreateEnum
CREATE TYPE "HighlightStatus" AS ENUM ('draft', 'published', 'archived');

-- CreateEnum
CREATE TYPE "ConfidenceLevel" AS ENUM ('automatic', 'extracted_from_document', 'manually_verified');

-- CreateEnum
CREATE TYPE "ManualEntryStatus" AS ENUM ('draft', 'pending_review', 'approved', 'rejected');

-- CreateTable
CREATE TABLE "municipalities" (
    "id" TEXT NOT NULL,
    "ibge_code" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'RJ',
    "is_active" BOOLEAN NOT NULL DEFAULT false,
    "config" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "municipalities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "auth_id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'editor',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "data_sources" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "base_url" TEXT NOT NULL,
    "access_type" "AccessType" NOT NULL,
    "schedule" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "config" JSONB,
    "last_success_at" TIMESTAMP(3),
    "municipality_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "data_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "collection_runs" (
    "id" TEXT NOT NULL,
    "source_id" TEXT NOT NULL,
    "status" "RunStatus" NOT NULL DEFAULT 'running',
    "trigger" TEXT NOT NULL DEFAULT 'cron',
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),
    "items_fetched" INTEGER NOT NULL DEFAULT 0,
    "items_upserted" INTEGER NOT NULL DEFAULT 0,
    "items_changed" INTEGER NOT NULL DEFAULT 0,
    "error_message" TEXT,

    CONSTRAINT "collection_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "raw_snapshots" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "external_id" TEXT,
    "url" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "payload" JSONB,
    "storage_path" TEXT,
    "sha256" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "raw_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "source_documents" (
    "id" TEXT NOT NULL,
    "municipality_id" TEXT,
    "source_id" TEXT,
    "run_id" TEXT,
    "title" TEXT NOT NULL,
    "official_url" TEXT NOT NULL,
    "storage_path" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "is_public" BOOLEAN NOT NULL DEFAULT true,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "previous_version_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "source_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "manual_entries" (
    "id" TEXT NOT NULL,
    "municipality_id" TEXT NOT NULL,
    "document_id" TEXT NOT NULL,
    "target_entity" TEXT NOT NULL,
    "target_id" TEXT,
    "payload" JSONB NOT NULL,
    "note" TEXT,
    "status" "ManualEntryStatus" NOT NULL DEFAULT 'draft',
    "created_by_id" TEXT NOT NULL,
    "reviewed_by_id" TEXT,
    "reviewed_at" TIMESTAMP(3),
    "review_note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "manual_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "change_logs" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "change_type" "ChangeType" NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "detected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "change_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agencies" (
    "id" TEXT NOT NULL,
    "municipality_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "AgencyKind" NOT NULL,
    "cnpj" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agencies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "suppliers" (
    "id" TEXT NOT NULL,
    "document" TEXT NOT NULL,
    "is_company" BOOLEAN NOT NULL DEFAULT true,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "suppliers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "procurements" (
    "id" TEXT NOT NULL,
    "pncp_id" TEXT NOT NULL,
    "agency_id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "modality" TEXT NOT NULL,
    "object" TEXT NOT NULL,
    "estimated_value" DECIMAL(14,2),
    "status" TEXT NOT NULL,
    "published_at" DATE,
    "source_url" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "procurements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contracts" (
    "id" TEXT NOT NULL,
    "pncp_id" TEXT NOT NULL,
    "agency_id" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "procurement_id" TEXT,
    "number" TEXT NOT NULL,
    "object" TEXT NOT NULL,
    "modality" TEXT,
    "is_price_registry" BOOLEAN NOT NULL DEFAULT false,
    "initial_value" DECIMAL(14,2) NOT NULL,
    "current_value" DECIMAL(14,2) NOT NULL,
    "signed_at" DATE,
    "starts_at" DATE,
    "ends_at" DATE,
    "status" "ContractStatus" NOT NULL DEFAULT 'active',
    "source_url" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "record_hash" TEXT NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "contracts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contract_amendments" (
    "id" TEXT NOT NULL,
    "contract_id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "description" TEXT,
    "value_delta" DECIMAL(14,2),
    "new_ends_at" DATE,
    "signed_at" DATE,
    "source_url" TEXT NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "contract_amendments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fiscal_entries" (
    "id" TEXT NOT NULL,
    "municipality_id" TEXT NOT NULL,
    "agency_id" TEXT,
    "year" INTEGER NOT NULL,
    "period" INTEGER NOT NULL,
    "report_type" "FiscalReportType" NOT NULL,
    "annex" TEXT NOT NULL,
    "account_code" TEXT NOT NULL,
    "account_name" TEXT NOT NULL,
    "category" "FiscalCategory" NOT NULL,
    "function" TEXT,
    "stage" "ExpenseStage" NOT NULL DEFAULT 'not_applicable',
    "amount" DECIMAL(14,2) NOT NULL,
    "source_url" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fiscal_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "federal_transfers" (
    "id" TEXT NOT NULL,
    "municipality_id" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "program" TEXT NOT NULL,
    "origin_agency" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reference_at" DATE NOT NULL,
    "situation" TEXT,
    "source_url" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "federal_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employees" (
    "id" TEXT NOT NULL,
    "agency_id" TEXT NOT NULL,
    "external_id" TEXT,
    "name" TEXT NOT NULL,
    "masked_doc" TEXT NOT NULL DEFAULT '',
    "role" TEXT NOT NULL,
    "department" TEXT NOT NULL,
    "bond" "EmploymentBond" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payroll_entries" (
    "id" TEXT NOT NULL,
    "employee_id" TEXT NOT NULL,
    "reference_month" DATE NOT NULL,
    "role" TEXT NOT NULL,
    "department" TEXT NOT NULL,
    "gross_pay" DECIMAL(14,2) NOT NULL,
    "deductions" DECIMAL(14,2) NOT NULL,
    "net_pay" DECIMAL(14,2) NOT NULL,
    "source_url" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,

    CONSTRAINT "payroll_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gazette_editions" (
    "id" TEXT NOT NULL,
    "municipality_id" TEXT NOT NULL,
    "edition_number" TEXT NOT NULL,
    "is_extra" BOOLEAN NOT NULL DEFAULT false,
    "published_at" DATE NOT NULL,
    "pdf_url" TEXT NOT NULL,
    "page_count" INTEGER,
    "full_text" TEXT,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'extracted_from_document',
    "document_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gazette_editions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gazette_acts" (
    "id" TEXT NOT NULL,
    "edition_id" TEXT NOT NULL,
    "act_type" "GazetteActType" NOT NULL,
    "title" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "page" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gazette_acts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "councilors" (
    "id" TEXT NOT NULL,
    "municipality_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "party" TEXT NOT NULL,
    "term_start" INTEGER NOT NULL,
    "term_end" INTEGER NOT NULL,
    "photo_url" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "source_url" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "councilors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bills" (
    "id" TEXT NOT NULL,
    "municipality_id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "author_id" TEXT,
    "author_name" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "status" "BillStatus" NOT NULL DEFAULT 'filed',
    "filed_at" DATE,
    "source_url" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "council_expenses" (
    "id" TEXT NOT NULL,
    "councilor_id" TEXT NOT NULL,
    "reference_month" DATE NOT NULL,
    "category" TEXT NOT NULL,
    "description" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,
    "source_url" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,

    CONSTRAINT "council_expenses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "indicators" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "theme" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "source_slug" TEXT NOT NULL,

    CONSTRAINT "indicators_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "indicator_values" (
    "id" TEXT NOT NULL,
    "indicator_id" TEXT NOT NULL,
    "municipality_id" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "value" DECIMAL(18,4) NOT NULL,
    "source_url" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,

    CONSTRAINT "indicator_values_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "highlights" (
    "id" TEXT NOT NULL,
    "municipality_id" TEXT,
    "slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "data_refs" JSONB,
    "status" "HighlightStatus" NOT NULL DEFAULT 'draft',
    "author_id" TEXT,
    "published_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "highlights_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "municipalities_ibge_code_key" ON "municipalities"("ibge_code");

-- CreateIndex
CREATE UNIQUE INDEX "municipalities_slug_key" ON "municipalities"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "users_auth_id_key" ON "users"("auth_id");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "data_sources_slug_key" ON "data_sources"("slug");

-- CreateIndex
CREATE INDEX "collection_runs_source_id_started_at_idx" ON "collection_runs"("source_id", "started_at");

-- CreateIndex
CREATE INDEX "raw_snapshots_run_id_idx" ON "raw_snapshots"("run_id");

-- CreateIndex
CREATE INDEX "raw_snapshots_external_id_idx" ON "raw_snapshots"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "source_documents_storage_path_key" ON "source_documents"("storage_path");

-- CreateIndex
CREATE UNIQUE INDEX "source_documents_previous_version_id_key" ON "source_documents"("previous_version_id");

-- CreateIndex
CREATE INDEX "source_documents_sha256_idx" ON "source_documents"("sha256");

-- CreateIndex
CREATE INDEX "source_documents_official_url_idx" ON "source_documents"("official_url");

-- CreateIndex
CREATE INDEX "manual_entries_status_idx" ON "manual_entries"("status");

-- CreateIndex
CREATE INDEX "manual_entries_target_entity_target_id_idx" ON "manual_entries"("target_entity", "target_id");

-- CreateIndex
CREATE INDEX "change_logs_entity_entity_id_idx" ON "change_logs"("entity", "entity_id");

-- CreateIndex
CREATE INDEX "change_logs_detected_at_idx" ON "change_logs"("detected_at");

-- CreateIndex
CREATE UNIQUE INDEX "agencies_cnpj_key" ON "agencies"("cnpj");

-- CreateIndex
CREATE INDEX "agencies_municipality_id_idx" ON "agencies"("municipality_id");

-- CreateIndex
CREATE UNIQUE INDEX "suppliers_document_key" ON "suppliers"("document");

-- CreateIndex
CREATE INDEX "suppliers_name_idx" ON "suppliers"("name");

-- CreateIndex
CREATE UNIQUE INDEX "procurements_pncp_id_key" ON "procurements"("pncp_id");

-- CreateIndex
CREATE INDEX "procurements_agency_id_published_at_idx" ON "procurements"("agency_id", "published_at");

-- CreateIndex
CREATE UNIQUE INDEX "contracts_pncp_id_key" ON "contracts"("pncp_id");

-- CreateIndex
CREATE INDEX "contracts_agency_id_signed_at_idx" ON "contracts"("agency_id", "signed_at");

-- CreateIndex
CREATE INDEX "contracts_supplier_id_idx" ON "contracts"("supplier_id");

-- CreateIndex
CREATE INDEX "contracts_status_idx" ON "contracts"("status");

-- CreateIndex
CREATE UNIQUE INDEX "contract_amendments_contract_id_number_key" ON "contract_amendments"("contract_id", "number");

-- CreateIndex
CREATE INDEX "fiscal_entries_municipality_id_year_category_idx" ON "fiscal_entries"("municipality_id", "year", "category");

-- CreateIndex
CREATE UNIQUE INDEX "fiscal_entries_municipality_id_year_period_report_type_anne_key" ON "fiscal_entries"("municipality_id", "year", "period", "report_type", "annex", "account_code", "stage");

-- CreateIndex
CREATE UNIQUE INDEX "federal_transfers_external_id_key" ON "federal_transfers"("external_id");

-- CreateIndex
CREATE INDEX "federal_transfers_municipality_id_reference_at_idx" ON "federal_transfers"("municipality_id", "reference_at");

-- CreateIndex
CREATE INDEX "employees_name_idx" ON "employees"("name");

-- CreateIndex
CREATE UNIQUE INDEX "employees_agency_id_name_masked_doc_key" ON "employees"("agency_id", "name", "masked_doc");

-- CreateIndex
CREATE INDEX "payroll_entries_reference_month_idx" ON "payroll_entries"("reference_month");

-- CreateIndex
CREATE UNIQUE INDEX "payroll_entries_employee_id_reference_month_key" ON "payroll_entries"("employee_id", "reference_month");

-- CreateIndex
CREATE INDEX "gazette_editions_municipality_id_published_at_idx" ON "gazette_editions"("municipality_id", "published_at");

-- CreateIndex
CREATE UNIQUE INDEX "gazette_editions_municipality_id_edition_number_published_a_key" ON "gazette_editions"("municipality_id", "edition_number", "published_at");

-- CreateIndex
CREATE INDEX "gazette_acts_edition_id_idx" ON "gazette_acts"("edition_id");

-- CreateIndex
CREATE INDEX "gazette_acts_act_type_idx" ON "gazette_acts"("act_type");

-- CreateIndex
CREATE UNIQUE INDEX "councilors_municipality_id_name_term_start_key" ON "councilors"("municipality_id", "name", "term_start");

-- CreateIndex
CREATE UNIQUE INDEX "bills_municipality_id_kind_number_year_key" ON "bills"("municipality_id", "kind", "number", "year");

-- CreateIndex
CREATE INDEX "council_expenses_councilor_id_reference_month_idx" ON "council_expenses"("councilor_id", "reference_month");

-- CreateIndex
CREATE UNIQUE INDEX "indicators_slug_key" ON "indicators"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "indicator_values_indicator_id_municipality_id_year_key" ON "indicator_values"("indicator_id", "municipality_id", "year");

-- CreateIndex
CREATE UNIQUE INDEX "highlights_slug_key" ON "highlights"("slug");

-- CreateIndex
CREATE INDEX "highlights_status_published_at_idx" ON "highlights"("status", "published_at");

-- AddForeignKey
ALTER TABLE "data_sources" ADD CONSTRAINT "data_sources_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_runs" ADD CONSTRAINT "collection_runs_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "data_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "raw_snapshots" ADD CONSTRAINT "raw_snapshots_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "collection_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "source_documents" ADD CONSTRAINT "source_documents_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "source_documents" ADD CONSTRAINT "source_documents_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "data_sources"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "source_documents" ADD CONSTRAINT "source_documents_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "collection_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "source_documents" ADD CONSTRAINT "source_documents_previous_version_id_fkey" FOREIGN KEY ("previous_version_id") REFERENCES "source_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manual_entries" ADD CONSTRAINT "manual_entries_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manual_entries" ADD CONSTRAINT "manual_entries_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manual_entries" ADD CONSTRAINT "manual_entries_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manual_entries" ADD CONSTRAINT "manual_entries_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "change_logs" ADD CONSTRAINT "change_logs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "collection_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agencies" ADD CONSTRAINT "agencies_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "procurements" ADD CONSTRAINT "procurements_agency_id_fkey" FOREIGN KEY ("agency_id") REFERENCES "agencies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "procurements" ADD CONSTRAINT "procurements_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_agency_id_fkey" FOREIGN KEY ("agency_id") REFERENCES "agencies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_procurement_id_fkey" FOREIGN KEY ("procurement_id") REFERENCES "procurements"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contract_amendments" ADD CONSTRAINT "contract_amendments_contract_id_fkey" FOREIGN KEY ("contract_id") REFERENCES "contracts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contract_amendments" ADD CONSTRAINT "contract_amendments_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fiscal_entries" ADD CONSTRAINT "fiscal_entries_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fiscal_entries" ADD CONSTRAINT "fiscal_entries_agency_id_fkey" FOREIGN KEY ("agency_id") REFERENCES "agencies"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fiscal_entries" ADD CONSTRAINT "fiscal_entries_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "federal_transfers" ADD CONSTRAINT "federal_transfers_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "federal_transfers" ADD CONSTRAINT "federal_transfers_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employees" ADD CONSTRAINT "employees_agency_id_fkey" FOREIGN KEY ("agency_id") REFERENCES "agencies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_entries" ADD CONSTRAINT "payroll_entries_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_entries" ADD CONSTRAINT "payroll_entries_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gazette_editions" ADD CONSTRAINT "gazette_editions_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gazette_editions" ADD CONSTRAINT "gazette_editions_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gazette_acts" ADD CONSTRAINT "gazette_acts_edition_id_fkey" FOREIGN KEY ("edition_id") REFERENCES "gazette_editions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "councilors" ADD CONSTRAINT "councilors_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bills" ADD CONSTRAINT "bills_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bills" ADD CONSTRAINT "bills_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "councilors"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bills" ADD CONSTRAINT "bills_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "council_expenses" ADD CONSTRAINT "council_expenses_councilor_id_fkey" FOREIGN KEY ("councilor_id") REFERENCES "councilors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "council_expenses" ADD CONSTRAINT "council_expenses_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "indicator_values" ADD CONSTRAINT "indicator_values_indicator_id_fkey" FOREIGN KEY ("indicator_id") REFERENCES "indicators"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "indicator_values" ADD CONSTRAINT "indicator_values_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "indicator_values" ADD CONSTRAINT "indicator_values_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "highlights" ADD CONSTRAINT "highlights_municipality_id_fkey" FOREIGN KEY ("municipality_id") REFERENCES "municipalities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "highlights" ADD CONSTRAINT "highlights_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

