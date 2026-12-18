import { sql } from "drizzle-orm";
import { 
  pgTable, 
  text, 
  varchar, 
  uuid, 
  timestamp, 
  integer, 
  decimal, 
  boolean, 
  jsonb,
  pgEnum,
  unique,
  index
} from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { z } from "zod";

// Enums
export const userRoleEnum = pgEnum('user_role', [
  'SUPER_ADMIN',
  'ADMIN',
  'MANAGER',
  'OEM_ADMIN',
  'DEALERSHIP_ADMIN',
  'SHOWROOM_MANAGER',
  'SALES_PERSON',
  'PARTNER_ADMIN',
  'PARTNER_STAFF',
  'DETAILING_PARTNER',
  // Company roles (see server/companyRoles.ts) and the installer twin of DETAILING_PARTNER.
  'NSM',
  'ASM',
  'ACCOUNTS',
  'INSTALLER_PARTNER'
]);

export const partnerTypeEnum = pgEnum('partner_type', ['STUDIO', 'INSTALLER']);

// Classifies a staff member's team for payout billing direction:
//   COMPANY   — our own team (we bill the partner when they work a partner's job)
//   PARTNER   — a partner admin's / distributor's team (the partner bills us)
//   FREELANCE — an independent team (we pay them directly)
export const teamTypeEnum = pgEnum('team_type', ['COMPANY', 'PARTNER', 'FREELANCE']);

export const workOrderStatusEnum = pgEnum('work_order_status', [
  'PENDING',
  'DRAFT',
  'SUBMITTED', 
  'ASSIGNED',
  'IN_PROGRESS',
  'COMPLETED_PENDING_APPROVAL',
  'APPROVED',
  'CLOSED',
  'CANCELLED',
  'REWORK_REQUESTED'
]);

export const jobCardStatusEnum = pgEnum('job_card_status', [
  'AWAITING_ACK',
  'ACKNOWLEDGED',
  'SCHEDULED',
  'REACHED',
  'IN_PROGRESS',
  'COMPLETED',
  'PENDING_APPROVAL',
  'APPROVED',
  'PENDING_SALES_INVOICE',
  'INVOICE_RAISED',
  'WARRANTY_REGISTRATION',
  'PAYMENT_PENDING',
  'REWORK_PERMISSION_REQUESTED',
  'REWORK_REQUESTED',
  'CLOSED',
  'NO_SHOW',
  'CANCELLED_BY_CUSTOMER',
  'CANCELLED',
  'PARTS_PENDING',
  'RESCHEDULED',
  // Checkup cards (15-day follow-up) carry their own status so they never look like a
  // normal scheduled job, and a reschedule keeps them a checkup instead of RESCHEDULED.
  'CHECKUP_SCHEDULED',
  'CHECKUP_DONE'
]);

export const allocationLevelEnum = pgEnum('allocation_level', ['DEALERSHIP', 'SHOWROOM']);
export const commissionTypeEnum = pgEnum('commission_type', ['PERCENT', 'AMOUNT']);

export const pricingTypeEnum = pgEnum('pricing_type', [
  'PARTNER_PRICING',     // What partner charges for services (existing)
  'DEALERSHIP_PRICING',  // What dealership is charged for services
  'DETAILER_PRICING',    // What detailer/installer earns for completing jobs
  'OEM_PRICING',         // OEM-level base pricing (fallback for all dealerships under OEM)
  'STAFF_PRICING'        // What an individual staff member earns: staff × billing entity × showroom × service category
]);

export const scopeEnum = pgEnum('scope', ['DEALERSHIP', 'SHOWROOM']);

export const otpVerificationsTypeEnum = pgEnum('otp_verification_type', ['EMAIL', 'SMS']);

// Vehicle Type Enum
export const vehicleTypeEnum = pgEnum("vehicle_type", ["HATCHBACK", "SEDAN", "SUV", "CROSSOVER", "LUXURY_SEDAN", "LUXURY_SUV", "COUPE", "CONVERTIBLE", "MPV", "PICKUP_TRUCK", "VAN", "ELECTRIC", "HYBRID"]);

// Service Categories Table (replaces enum for dynamic management)
export const serviceCategories = pgTable("service_categories", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull().unique(), // Display name (e.g., "Paint Protection Film")
  code: text("code").notNull().unique(), // Internal code (e.g., "PPF")
  description: text("description"), // Optional description
  icon: text("icon"), // Optional icon name/class
  color: text("color"), // Optional color code for badges
  active: boolean("active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

// Keep legacy enum for migration purposes (will be removed later)
export const serviceGroupValues = ["PPF", "CERAMIC_COATING", "WINDOW_TINTING", "PAINT_CORRECTION", "INTERIOR_PROTECTION", "ACCESSORIES", "MAINTENANCE", "DETAILING", "CUSTOMIZATION"] as const;
export const serviceGroupEnum = pgEnum("service_group", serviceGroupValues);

// Availability Scope Values
export const availabilityScopeValues = ["GLOBAL", "OEM_SPECIFIC", "DEALERSHIP_SPECIFIC", "MULTIPLE_OEMS", "MULTIPLE_DEALERSHIPS"] as const;

// Core Organization Tables
export const oems = pgTable("oems", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  brandCode: text("brand_code").notNull().unique(),
  logoUrl: text("logo_url"),
  contactPersonName: text("contact_person_name"),
  contactEmail: text("contact_email"),
  contactPhone: text("contact_phone"),
  address: text("address"),
  billToAddress: jsonb("bill_to_address"),
  billJobsDirectlyToOem: boolean("bill_jobs_directly_to_oem").default(false),
  active: boolean("active").default(true),
  photoUrl: text("photo_url"), // logo / photo shown on the card (uploaded via /api/objects/upload-file)
  // Demo / test brand (used for training videos and notification tests). Kept out of
  // company-wide counts such as "Served So Far". Set directly in the database.
  isDemo: boolean("is_demo").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

export const dealerships = pgTable("dealerships", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  code: text("code").notNull(),
  username: text("username").unique(),
  oeDealerCode: text("oe_dealer_code"),
  parentCode: text("parent_code"),
  oemRegion: text("oem_region"),
  contactPersonName: text("contact_person_name"),
  contactEmail: text("contact_email"),
  contactPhone: text("contact_phone"),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  pincode: text("pincode"),
  billToAddress: jsonb("bill_to_address"),
  billDirectlyToDealership: boolean("bill_directly_to_dealership").default(false),
  active: boolean("active").default(true),
  photoUrl: text("photo_url"), // logo / photo shown on the card (uploaded via /api/objects/upload-file)
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
}, (table) => {
  return {
    stateIdx: index("dealerships_state_idx").on(table.state),
    cityIdx: index("dealerships_city_idx").on(table.city)
  };
});

export const dealershipOemMapping = pgTable("dealership_oem_mapping", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  dealershipId: uuid("dealership_id").references(() => dealerships.id, { onDelete: 'cascade' }).notNull(),
  oemId: uuid("oem_id").references(() => oems.id, { onDelete: 'cascade' }).notNull(),
  status: text("status").default("active").notNull(), // active/inactive
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

export const showrooms = pgTable("showrooms", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  dealershipId: uuid("dealership_id").references(() => dealerships.id).notNull(),
  oemId: uuid("oem_id").references(() => oems.id).notNull(),
  name: text("name").notNull(),
  code: text("code").notNull(),
  oeDealerCode: text("oe_dealer_code"),
  parentCode: text("parent_code"),
  oemRegion: text("oem_region"),
  managerName: text("manager_name"),
  contactEmail: text("contact_email"),
  contactPhone: text("contact_phone"),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  pincode: text("pincode"),
  billToAddress: jsonb("bill_to_address"),
  shipToAddress: jsonb("ship_to_address"),
  billDirectlyToShowroom: boolean("bill_directly_to_showroom").default(false),
  active: boolean("active").default(true),
  photoUrl: text("photo_url"), // logo / photo shown on the card (uploaded via /api/objects/upload-file)
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
}, (table) => {
  return {
    dealershipIdx: index("showrooms_dealership_idx").on(table.dealershipId),
    oemIdx: index("showrooms_oem_idx").on(table.oemId),
    stateIdx: index("showrooms_state_idx").on(table.state),
    cityIdx: index("showrooms_city_idx").on(table.city)
  };
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  username: text("username").notNull().unique(),
  email: text("email").unique(),
  phone: text("phone"),
  passwordHash: text("password_hash").notNull(),
  role: userRoleEnum("role").notNull(),
  // Team classification for payout billing direction (set by admins for staff users).
  teamType: teamTypeEnum("team_type"),
  oemId: uuid("oem_id").references(() => oems.id),
  dealershipId: uuid("dealership_id").references(() => dealerships.id),
  showroomId: uuid("showroom_id").references(() => showrooms.id),
  partnerId: uuid("partner_id"),
  allowedStates: jsonb("allowed_states").$type<string[]>(),
  // ASM only: dealership ids this Area Sales Manager covers.
  allowedDealershipIds: jsonb("allowed_dealership_ids").$type<string[]>(),
  isActive: boolean("is_active").default(true),
  name: text("name").notNull(),
  emailVerified: boolean("email_verified").default(false),
  phoneVerified: boolean("phone_verified").default(false),
  profileCompleted: boolean("profile_completed").default(false),
  resetToken: text("reset_token"),
  resetTokenExpiry: timestamp("reset_token_expiry"),
  showServicePrices: boolean("show_service_prices").default(true),
  // Data carried over from the Pulse platform for webhook-created staff users.
  // requestedSetuPartnerId / invitedBy* are AUDIT-ONLY (who invited this person)
  // — working-partner assignment lives in partnerStaffAssignments.
  pulseMetadata: jsonb("pulse_metadata").$type<{
    state?: string;
    city?: string;
    postalCode?: string;
    pulseUserId?: string;
    requestedSetuPartnerId?: string;
    invitedByUserId?: string;
    invitedByName?: string;
    invitedByRole?: string;
    source?: string;
  }>(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
}, (table) => {
  return {
    showroomIdx: index("users_showroom_idx").on(table.showroomId),
    dealershipIdx: index("users_dealership_idx").on(table.dealershipId),
    oemIdx: index("users_oem_idx").on(table.oemId),
    partnerIdx: index("users_partner_idx").on(table.partnerId)
  };
});

export const otpVerifications = pgTable("otp_verifications", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid("user_id").references(() => users.id).notNull(),
  type: otpVerificationsTypeEnum("type").notNull(),
  code: text("code").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  verified: boolean("verified").default(false),
  attempts: integer("attempts").default(0),
  createdAt: timestamp("created_at").defaultNow()
});

export const salesPersons = pgTable("sales_persons", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  showroomId: uuid("showroom_id").references(() => showrooms.id).notNull(),
  name: text("name").notNull(),
  phone: text("phone"),
  email: text("email"),
  active: boolean("active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

// Partner Tables
export const partners = pgTable("partners", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  type: partnerTypeEnum("type").notNull(),
  displayName: text("display_name").notNull(),
  contactPersonName: text("contact_person_name"),
  email: text("email"),
  gstin: text("gstin"),
  pan: text("pan"),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  pincode: text("pincode"),
  phone: text("phone"),
  active: boolean("active").default(true),
  canViewJobCardPrice: boolean("can_view_job_card_price").default(false),
  billToAddressLine1: text("bill_to_address_line_1"),
  billToCity: text("bill_to_city"),
  billToState: text("bill_to_state"),
  billToPincode: text("bill_to_pincode"),
  billToGstin: text("bill_to_gstin"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

export const partnerMembers = pgTable("partner_members", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  partnerId: uuid("partner_id").references(() => partners.id).notNull(),
  userId: uuid("user_id").references(() => users.id).notNull(),
  role: text("role").notNull(), // ADMIN, STAFF
  createdAt: timestamp("created_at").defaultNow()
});

// Working-partner assignments for staff users (PARTNER_STAFF / DETAILING_PARTNER).
// A staff member can work for MULTIPLE partners at once; PARTNER_ADMIN users
// keep the single users.partnerId scalar. Assignment is managed by admins from
// the Pending Partners screen — invites never auto-assign (audit-only).
export const partnerStaffAssignments = pgTable("partner_staff_assignments", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  partnerId: uuid("partner_id").references(() => partners.id, { onDelete: 'cascade' }).notNull(),
  userId: uuid("user_id").references(() => users.id, { onDelete: 'cascade' }).notNull(),
  status: text("status").default("active").notNull(), // active / inactive
  assignedByUserId: uuid("assigned_by_user_id").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
}, (table) => ({
  uniquePartnerStaff: unique("unique_partner_staff_assignment").on(table.partnerId, table.userId),
  psaUserIdx: index("partner_staff_assignments_user_idx").on(table.userId),
  psaPartnerIdx: index("partner_staff_assignments_partner_idx").on(table.partnerId)
}));

// Partner-OEM mapping for multi-tenant access control
export const partnerOems = pgTable("partner_oems", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  partnerId: uuid("partner_id").references(() => partners.id).notNull(),
  oemId: uuid("oem_id").references(() => oems.id).notNull(),
  active: boolean("active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

// Partner-Showroom mapping for one-to-many relationship
export const partnerShowroomMapping = pgTable("partner_showroom_mapping", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  partnerId: uuid("partner_id").references(() => partners.id).notNull(),
  showroomId: uuid("showroom_id").references(() => showrooms.id).notNull(),
  status: text("status").default("active"), // active or inactive
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
}, (table) => ({
  // Ensure unique partner-showroom combination
  uniquePartnerShowroom: unique("unique_partner_showroom").on(table.partnerId, table.showroomId)
}));

// Showroom allocation for DETAILING_PARTNER users (subset of their parent partner's showrooms)
export const detailingPartnerShowrooms = pgTable("detailing_partner_showrooms", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  detailingPartnerId: uuid("detailing_partner_id").references(() => users.id, { onDelete: 'cascade' }).notNull(),
  showroomId: uuid("showroom_id").references(() => showrooms.id, { onDelete: 'cascade' }).notNull(),
  status: text("status").default("active").notNull(), // active / inactive
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
}, (table) => ({
  uniqueDetailingPartnerShowroom: unique("unique_detailing_partner_showroom").on(table.detailingPartnerId, table.showroomId)
}));

export const allocations = pgTable("allocations", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  level: allocationLevelEnum("level").notNull(),
  levelId: uuid("level_id").notNull(), // dealership_id or showroom_id
  partnerId: uuid("partner_id").references(() => partners.id).notNull(),
  priority: integer("priority").notNull(),
  partnerBillsDirectly: boolean("partner_bills_directly").default(false),
  active: boolean("active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

// Allocation-Brand mapping for brand-scoped partner allocations
export const allocationBrands = pgTable("allocation_brands", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  allocationId: uuid("allocation_id").references(() => allocations.id, { onDelete: 'cascade' }).notNull(),
  brandId: uuid("brand_id").references(() => brands.id).notNull(),
  createdAt: timestamp("created_at").defaultNow()
}, (table) => ({
  uniqueAllocationBrand: unique("unique_allocation_brand").on(table.allocationId, table.brandId)
}));

// Vehicle and Service Catalog  
export const vehicleModels = pgTable("vehicle_models", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  oemId: uuid("oem_id").references(() => oems.id).notNull(),
  modelName: text("model_name").notNull(),
  vehicleType: vehicleTypeEnum("vehicle_type"), // Vehicle category (Hatchback, Sedan, SUV, etc.)
  ppfQtyConsumption: decimal("ppf_qty_consumption", { precision: 10, scale: 2 }).default("0.00"), // PPF material consumption in sq.ft
  photoUrl: text("photo_url"), // vehicle photo shown on the Vehicle Data Management cards
  active: boolean("active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

export const vehicleVariants = pgTable("vehicle_variants", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  modelId: uuid("model_id").references(() => vehicleModels.id).notNull(),
  variantName: text("variant_name").notNull(),
  fuelType: text("fuel_type"), // PETROL, DIESEL, ELECTRIC, HYBRID
  transmission: text("transmission"), // MANUAL, AUTOMATIC, CVT
  engineCapacity: text("engine_capacity"), // 1.2L, 1.5L, etc.
  active: boolean("active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

export const services = pgTable("services", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  code: text("code").notNull().unique(),
  description: text("description"),
  serviceCategoryId: uuid("service_category_id").references(() => serviceCategories.id), // Reference to service categories table
  serviceGroup: serviceGroupEnum("service_group"), // Legacy field - will be migrated and removed
  productBrand: text("product_brand"), // Brand used for this service (e.g., 3M, XPEL, etc.)
  availabilityScope: text("availability_scope").default("GLOBAL"), // GLOBAL, OEM, DEALERSHIP, MULTIPLE
  oemId: uuid("oem_id").references(() => oems.id), // Required if scope is OEM or DEALERSHIP (legacy)
  dealershipId: uuid("dealership_id").references(() => dealerships.id), // Required if scope is DEALERSHIP (legacy)
  oemIds: text("oem_ids").array(), // Multiple OEM IDs for MULTIPLE scope
  dealershipIds: text("dealership_ids").array(), // Multiple dealership IDs for MULTIPLE scope
  active: boolean("active").default(true),
  meta: jsonb("meta"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

// Brands Module
export const brands = pgTable("brands", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull().unique(),
  description: text("description"),
  active: boolean("active").default(true),
  // WhatsApp Business API (WABA) Configuration
  wabaPhoneNumberId: text("waba_phone_number_id"), // Meta WABA Phone Number ID for this brand
  wabaBusinessAccountId: text("waba_business_account_id"), // Meta WABA Business Account ID
  wabaAccessToken: text("waba_access_token"), // Optional: Brand-specific access token
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

// WhatsApp Templates - Map brands to Meta WABA approved templates
export const whatsappTemplates = pgTable("whatsapp_templates", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  brandId: uuid("brand_id").references(() => brands.id, { onDelete: 'cascade' }).notNull(),
  eventType: text("event_type").notNull(), // job_card_created, job_card_scheduled, job_card_completed, etc.
  templateName: text("template_name").notNull(), // Meta WABA template name (e.g., stek_job_card_created_en)
  languageCode: text("language_code").default("en").notNull(),
  parametersCount: integer("parameters_count").default(0).notNull(), // Number of parameters in template
  parameters: jsonb("parameters"), // Parameter names/descriptions for reference
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
}, (table) => ({
  uniqueBrandEvent: unique("unique_brand_event").on(table.brandId, table.eventType)
}));

// Raw Materials Module
export const rawMaterials = pgTable("raw_materials", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull().unique(),
  brandId: uuid("brand_id").references(() => brands.id),
  active: boolean("active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

// Service-RawMaterial Mapping (many-to-many)
export const serviceRawMaterials = pgTable("service_raw_materials", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  serviceId: uuid("service_id").references(() => services.id, { onDelete: 'cascade' }).notNull(),
  rawMaterialId: uuid("raw_material_id").references(() => rawMaterials.id, { onDelete: 'cascade' }).notNull(),
  createdAt: timestamp("created_at").defaultNow()
}, (table) => ({
  uniqueServiceMaterial: unique("unique_service_material").on(table.serviceId, table.rawMaterialId)
}));

// Pricing and Commission Rules
export const pricingRules = pgTable("pricing_rules", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  pricingType: pricingTypeEnum("pricing_type").notNull().default('PARTNER_PRICING'),
  
  // For PARTNER_PRICING (existing functionality)
  partnerId: uuid("partner_id").references(() => partners.id),
  scope: scopeEnum("scope"),
  scopeId: uuid("scope_id"), // dealership_id or showroom_id for partner pricing
  
  // For DEALERSHIP_PRICING (Service + Vehicle Model + Dealership)
  dealershipId: uuid("dealership_id").references(() => dealerships.id),
  
  // For DETAILER_PRICING (Detailer + Service Category - no vehicle model needed)
  detailerId: uuid("detailer_id").references(() => partners.id), // References partner with INSTALLER type
  
  // For OEM_PRICING (OEM-level base pricing - fallback for all dealerships)
  oemId: uuid("oem_id").references(() => oems.id),

  // For STAFF_PRICING (individual staff payout: staff × billing entity × showroom × service category)
  // All four are NULL for the other pricing types. serviceCategoryId / priceAmount /
  // effectiveFrom / effectiveTo / status are reused from the common fields below.
  staffUserId: uuid("staff_user_id").references(() => users.id), // PARTNER_STAFF / DETAILING_PARTNER user
  billingEntityType: text("billing_entity_type"), // 'COMPANY' (Plus Nine One) or 'PARTNER'
  billingEntityId: uuid("billing_entity_id").references(() => partners.id), // partner when billingEntityType = 'PARTNER', NULL for COMPANY
  showroomId: uuid("showroom_id").references(() => showrooms.id),

  // Common fields for all pricing types
  vehicleModelId: uuid("vehicle_model_id").references(() => vehicleModels.id), // Optional: Not needed for DETAILER_PRICING
  vehicleVariantId: uuid("vehicle_variant_id").references(() => vehicleVariants.id), // Optional
  
  // Service reference - use serviceId for partner/dealership pricing, serviceCategoryId for detailer pricing
  serviceId: uuid("service_id").references(() => services.id), // For PARTNER_PRICING and DEALERSHIP_PRICING - OPTIONAL
  serviceCategoryId: uuid("service_category_id").references(() => serviceCategories.id), // For DETAILER_PRICING
  
  priceAmount: decimal("price_amount", { precision: 10, scale: 2 }).notNull(),
  currency: text("currency").default("INR"),
  effectiveFrom: timestamp("effective_from").notNull(),
  effectiveTo: timestamp("effective_to"),
  status: text("status").default("ACTIVE"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

export const commissionRules = pgTable("commission_rules", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  
  // Hierarchical organization levels - only one should be set per rule
  oemId: uuid("oem_id").references(() => oems.id), // OEM-level commission (applies to all dealerships/showrooms under OEM)
  dealershipId: uuid("dealership_id").references(() => dealerships.id), // Dealership-level commission (applies to all showrooms under dealership)
  showroomId: uuid("showroom_id").references(() => showrooms.id), // Showroom-level commission (applies only to specific showroom)
  
  salesPersonId: uuid("sales_person_id"), // References user ID with SALES_PERSON role (not sales_persons table)
  serviceId: uuid("service_id").references(() => services.id), // Optional: specific service or applies to all
  serviceCategoryId: uuid("service_category_id").references(() => serviceCategories.id), // Optional: service category instead of specific service
  type: commissionTypeEnum("type").notNull(), // PERCENT or AMOUNT
  valueNumeric: decimal("value_numeric", { precision: 10, scale: 2 }).notNull(),
  capAmount: decimal("cap_amount", { precision: 10, scale: 2 }), // Maximum commission amount
  floorAmount: decimal("floor_amount", { precision: 10, scale: 2 }), // Minimum commission amount
  effectiveFrom: timestamp("effective_from").notNull(),
  effectiveTo: timestamp("effective_to"),
  status: text("status").default("ACTIVE"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

// Work Execution
export const workOrders = pgTable("work_orders", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  oemId: uuid("oem_id").references(() => oems.id).notNull(),
  dealershipId: uuid("dealership_id").references(() => dealerships.id).notNull(),
  showroomId: uuid("showroom_id").references(() => showrooms.id).notNull(),
  createdByUserId: uuid("created_by_user_id").references(() => users.id).notNull(),
  status: workOrderStatusEnum("status").default("DRAFT"),
  vehicleModelId: uuid("vehicle_model_id").references(() => vehicleModels.id).notNull(),
  vehicleVariantId: varchar("vehicle_variant_id"), // Keep as varchar to match existing data
  variant: text("variant"), // Add missing variant column from database
  regNo: text("reg_no"),
  serviceId: uuid("service_id").references(() => services.id).notNull(),
  quantity: integer("quantity").default(1),
  estimatedPrice: decimal("estimated_price", { precision: 10, scale: 2 }), // Auto-calculated from pricing rules
  notes: text("notes"),
  appointmentAt: timestamp("appointment_at"), // Appointment date and time chosen at booking
  salesPersonId: uuid("sales_person_id"), // References user ID with SALES_PERSON role
  assignedPartnerId: uuid("assigned_partner_id").references(() => partners.id),
  assignedJobCardId: uuid("assigned_job_card_id"),
  customerName: text("customer_name"),
  customerPhone: text("customer_phone"),
  customerEmail: text("customer_email"),
  customerAddress: text("customer_address"),
  billFrom: jsonb("bill_from"), // Billing entity (Plus Nine One Inc or Partner)
  billTo: jsonb("bill_to"), // Customer entity (OEM/Dealership/Showroom)
  shipTo: jsonb("ship_to"), // Shipping address (Showroom)
  cancelledReason: text("cancelled_reason"), // Reason for cancellation
  cancelledAt: timestamp("cancelled_at"), // When it was cancelled
  cancelledBy: uuid("cancelled_by").references(() => users.id), // Who cancelled it
  // Soft-delete (admin "delete" of a work order + its job card). The row is NOT removed
  // from the DB — it is stamped here and excluded from every list/detail read path, so it
  // vanishes from the UI while remaining recoverable (clear these three columns to restore).
  // Distinct from cancel: cancel keeps the WO visible with a CANCELLED status.
  deletedAt: timestamp("deleted_at"),
  deletedReason: text("deleted_reason"),
  deletedBy: uuid("deleted_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
}, (table) => {
  return {
    showroomIdx: index("work_orders_showroom_idx").on(table.showroomId),
    deletedAtIdx: index("work_orders_deleted_at_idx").on(table.deletedAt),
    dealershipIdx: index("work_orders_dealership_idx").on(table.dealershipId),
    oemIdx: index("work_orders_oem_idx").on(table.oemId),
    statusIdx: index("work_orders_status_idx").on(table.status),
    partnerIdx: index("work_orders_partner_idx").on(table.assignedPartnerId)
  };
});

export const jobCards = pgTable("job_cards", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  workOrderId: uuid("work_order_id").references(() => workOrders.id).notNull(),
  partnerId: uuid("partner_id").references(() => partners.id).notNull(),
  assignedInstallerId: uuid("assigned_installer_id").references(() => users.id), // Sub-installer assignment
  status: jobCardStatusEnum("status").default("AWAITING_ACK"),
  acknowledgedAt: timestamp("acknowledged_at"), // When job was acknowledged
  scheduledAt: timestamp("scheduled_at"),
  // Pre-installation inspection
  preInstallationPhotoFront: text("pre_installation_photo_front"),
  preInstallationPhotoBack: text("pre_installation_photo_back"),
  preInstallationPhotoLeft: text("pre_installation_photo_left"),
  preInstallationPhotoRight: text("pre_installation_photo_right"),
  preInstallationRemarks: text("pre_installation_remarks"),
  preInstallationCompletedAt: timestamp("pre_installation_completed_at"),
  preInstallationCompletedBy: uuid("pre_installation_completed_by").references(() => users.id),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  checklistJson: jsonb("checklist_json"),
  remarks: text("remarks"), // General remarks
  partnerRemarks: text("partner_remarks"), // Completion remarks from partner
  materialConsumptionJson: jsonb("material_consumption_json"), // Quantities consumed
  batchNumbers: text("batch_numbers"), // Material batch tracking
  batchNumberImage: text("batch_number_image"), // Photo of batch number sticker/label
  approvalRequestedAt: timestamp("approval_requested_at"),
  approvedAt: timestamp("approved_at"),
  approvedByUserId: uuid("approved_by_user_id").references(() => users.id),
  // Settlement fields (post-approval)
  paymentSettledAt: timestamp("payment_settled_at"),
  salesInvoiceNumber: text("sales_invoice_number"),
  // Which company billing entity issued the invoice (billing_entities key, derived from the
  // invoice-number prefix: ST → Plus Nine One Inc, P91TFPL → PlusNineOne Tech Films). Null for
  // partner-billed invoices and legacy free-text numbers. See migrations/0015_invoice_company.sql.
  invoiceCompany: text("invoice_company"),
  invoiceRaisedAt: timestamp("invoice_raised_at"),
  warrantyAppliedAt: timestamp("warranty_applied_at"),
  warrantyReferenceNumber: text("warranty_reference_number"),
  // E-Warranty application tracking
  eWarrantyApplied: boolean("e_warranty_applied").default(false),
  eWarrantyAppliedAt: timestamp("e_warranty_applied_at"),
  // P91 flow only: snapshot of the warranty card P91Elite issued, captured at
  // registration from the payload we sent plus the code it returned. Lets the job
  // card render the card without calling Elite, and carries the lot numbers that
  // Elite's public verify endpoint deliberately withholds. Null for STEK cards and
  // for P91 cards registered before this field existed (those render live by code).
  warrantyCardJson: jsonb("warranty_card_json"),
  pricingSnapshotJson: jsonb("pricing_snapshot_json"),
  commissionSnapshotJson: jsonb("commission_snapshot_json"),
  billingValue: decimal("billing_value", { precision: 10, scale: 2 }), // Auto-populated from Work Order total
  billFrom: jsonb("bill_from"), // Billing entity (Plus Nine One Inc or Partner)
  billTo: jsonb("bill_to"), // Customer entity (OEM/Dealership/Showroom)
  shipTo: jsonb("ship_to"), // Shipping address (Showroom)
  partnerBilledDirectly: boolean("partner_billed_directly").default(false), // Flag if partner billed customer
  // Rework tracking fields
  reworkReason: text("rework_reason"), // Reason for requesting rework
  reworkDetailsJson: jsonb("rework_details_json"), // { photos: string[], approxQuantitySq: number, parts: string[] }
  reworkRequestedAt: timestamp("rework_requested_at"), // When rework was requested
  reworkRequestedBy: uuid("rework_requested_by").references(() => users.id), // Who requested rework
  reworkCompletedAt: timestamp("rework_completed_at"), // When rework was completed
  reworkCompletedBy: uuid("rework_completed_by").references(() => users.id), // Who completed rework
  // Rework chaining: when a card is reworked, a NEW card is created against the same work order
  // and this points back to the original card it reworks (soft link, like work_orders.assigned_job_card_id).
  reworkOfJobCardId: uuid("rework_of_job_card_id"),
  // Reverse link on the PRIMARY card: the latest rework card spawned from it (so the primary shows
  // "Rework: JC-XXXX"). Set when a rework card is created; the rework card closes on completion and
  // the primary returns to PENDING_APPROVAL.
  reworkJobCardId: uuid("rework_job_card_id"),
  // Cluster 2 — reschedule + reached tracking.
  rescheduleCount: integer("reschedule_count").default(0), // times rescheduled (limit 3, super admin unlimited)
  rescheduleReason: text("reschedule_reason"),             // reason for the latest reschedule
  rescheduleParty: text("reschedule_party"),                // who this reschedule is attributed to: SHOWROOM | TEAM (Super Admin only choice)
  reachedAt: timestamp("reached_at"),                      // when the team was marked on-site
  reachedBy: uuid("reached_by").references(() => users.id),
  // (legacy) column from an earlier design where a team-change reschedule spawned a new card;
  // the corrected flow keeps the same card + a trail entry, so this is no longer written.
  supersededByJobCardId: uuid("superseded_by_job_card_id"),
  // Append-only history of events that don't have their own single timestamp column — reschedules,
  // team changes, pre-install pass/fail. Each entry: { at, type, detail, by, byRole }.
  timelineTrail: jsonb("timeline_trail"),
  // Pre-installation check outcome — 'PASS' unlocks Start; 'FAIL' sends the job back to reschedule.
  preInstallResult: text("pre_install_result"),
  // 15-day post-approval checkup. On the PRIMARY card: checkupDueAt is set at approval. A CHECKUP
  // card is a separate job card with checkupOfJobCardId pointing back to its primary.
  checkupOfJobCardId: uuid("checkup_of_job_card_id"),
  checkupDueAt: timestamp("checkup_due_at"),
  checkupDoneAt: timestamp("checkup_done_at"),
  checkupNotes: text("checkup_notes"),
  // Billing (recorded at approval): the 3-party trail + an editable price until invoiced.
  billingTrailJson: jsonb("billing_trail_json"), // { team, middle: 'COMPANY'|partnerAdminId, showroom, rule }
  billingPrice: decimal("billing_price", { precision: 12, scale: 2 }),
  // Sq ft of PPF roll consumed so far — captured (mandatory) when a STARTED job is rescheduled, so the
  // material used before the pause is recorded. Latest value here; each capture is also logged to the trail.
  rollUsedSqft: decimal("roll_used_sqft", { precision: 10, scale: 2 }),
  // Soft-delete — set when the parent work order is deleted (admin). Excluded from every job-card
  // list/detail read path so the card disappears from the UI while staying recoverable. See the
  // matching columns on work_orders above.
  deletedAt: timestamp("deleted_at"),
  deletedReason: text("deleted_reason"),
  deletedBy: uuid("deleted_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

export const jobCardMedia = pgTable("job_card_media", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  jobCardId: uuid("job_card_id").references(() => jobCards.id).notNull(),
  type: text("type").notNull(), // IMAGE, VIDEO
  url: text("url").notNull(),
  caption: text("caption"),
  createdAt: timestamp("created_at").defaultNow()
});

// Per-team payout lines that feed the Payout Settlement card. One TEAM line per team
// that worked the card (created at each reschedule-handoff for the outgoing team, and at
// completion for the final team), plus manual REWORK lines. A single-team card (no
// handoff) freezes its one line's amount from the Staff Pricing rule; multi-team cards
// leave amounts null for a manual, roll-based split at settlement. See Payout Settlement.
export const jobCardPayoutLines = pgTable("job_card_payout_lines", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  jobCardId: uuid("job_card_id").references(() => jobCards.id, { onDelete: 'cascade' }).notNull(),
  staffUserId: uuid("staff_user_id").references(() => users.id).notNull(),
  teamType: teamTypeEnum("team_type"),        // snapshot of the staff's team type (billing direction)
  lineType: text("line_type").notNull(),      // 'TEAM' | 'REWORK'
  paidByParty: text("paid_by_party"),         // 'COMPANY' | 'PARTNER' — set by hand on REWORK lines
  rollUsedSqft: decimal("roll_used_sqft", { precision: 10, scale: 2 }),
  amount: decimal("amount", { precision: 10, scale: 2 }), // null = to be entered manually at settlement
  amountSource: text("amount_source"),        // 'MATRIX' (frozen) | 'MANUAL'
  pricingRuleId: uuid("pricing_rule_id").references(() => pricingRules.id), // rule used when frozen
  note: text("note"),                         // free text, e.g. rework detail
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
}, (table) => ({
  jcplJobCardIdx: index("job_card_payout_lines_job_card_idx").on(table.jobCardId),
  jcplStaffIdx: index("job_card_payout_lines_staff_idx").on(table.staffUserId)
}));

export const approvals = pgTable("approvals", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  jobCardId: uuid("job_card_id").references(() => jobCards.id).notNull(),
  approverUserId: uuid("approver_user_id").references(() => users.id).notNull(),
  status: text("status").notNull(), // APPROVED, REJECTED, REWORK_REQUESTED
  remarks: text("remarks"),
  decidedAt: timestamp("decided_at").defaultNow()
});

// Money and Reporting
// Define payout status enum
export const payoutStatusEnum = pgEnum("payout_status", ["pending_review", "due", "paid", "cancelled"]);

export const payouts = pgTable("payouts", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  jobCardId: uuid("job_card_id").references(() => jobCards.id).notNull(),
  partnerId: uuid("partner_id").references(() => partners.id).notNull(),
  grossAmount: decimal("gross_amount", { precision: 10, scale: 2 }).notNull(),
  adjustmentsJson: jsonb("adjustments_json"),
  netAmount: decimal("net_amount", { precision: 10, scale: 2 }).notNull(),
  status: payoutStatusEnum("status").default("pending_review"),
  paidAt: timestamp("paid_at"),
  paymentReference: text("payment_reference"),
  settledBy: uuid("settled_by").references(() => users.id),
  settledAt: timestamp("settled_at"),
  createdAt: timestamp("created_at").defaultNow()
});

// OEM Royalty Management
export const oemRoyaltyRules = pgTable("oem_royalty_rules", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  oemId: uuid("oem_id").references(() => oems.id).notNull().unique(),
  royaltyPercentage: decimal("royalty_percentage", { precision: 5, scale: 2 }).notNull(), // e.g., 5.50% stored as 5.50
  isActive: boolean("is_active").default(true),
  effectiveFrom: timestamp("effective_from").defaultNow(),
  effectiveTo: timestamp("effective_to"),
  createdBy: uuid("created_by").references(() => users.id),
  updatedBy: uuid("updated_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

export const oemRoyaltyCalculations = pgTable("oem_royalty_calculations", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  workOrderId: uuid("work_order_id").references(() => workOrders.id).notNull(),
  oemId: uuid("oem_id").references(() => oems.id).notNull(),
  royaltyRuleId: uuid("royalty_rule_id").references(() => oemRoyaltyRules.id).notNull(),
  workOrderValue: decimal("work_order_value", { precision: 10, scale: 2 }).notNull(),
  royaltyPercentage: decimal("royalty_percentage", { precision: 5, scale: 2 }).notNull(),
  royaltyAmount: decimal("royalty_amount", { precision: 10, scale: 2 }).notNull(),
  calculatedAt: timestamp("calculated_at").defaultNow(),
  status: text("status").default("PENDING").notNull(), // PENDING, ACCRUED, PAID
  settledAt: timestamp("settled_at"),
  paymentReference: text("payment_reference"),
  createdAt: timestamp("created_at").defaultNow()
});

export const commissions = pgTable("commissions", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  jobCardId: uuid("job_card_id").references(() => jobCards.id), // Keep for backward compatibility  
  workOrderId: uuid("work_order_id").references(() => workOrders.id).notNull(), // Primary link for sales commissions
  showroomId: uuid("showroom_id").references(() => showrooms.id).notNull(),
  salesPersonId: uuid("sales_person_id").references(() => salesPersons.id),
  basis: text("basis").notNull(),
  value: decimal("value", { precision: 10, scale: 2 }).notNull(),
  computedAmount: decimal("computed_amount", { precision: 10, scale: 2 }).notNull(),
  status: text("status").default("PENDING"),
  paidAt: timestamp("paid_at"),
  paymentReference: text("payment_reference"),
  settledBy: uuid("settled_by").references(() => users.id),
  settledAt: timestamp("settled_at"),
  createdAt: timestamp("created_at").defaultNow()
});

// System Tables
export const auditLogs = pgTable("audit_logs", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  actorUserId: uuid("actor_user_id").references(() => users.id),
  entity: text("entity").notNull(),
  entityId: uuid("entity_id").notNull(),
  action: text("action").notNull(),
  diffJson: jsonb("diff_json"),
  createdAt: timestamp("created_at").defaultNow()
});

// Outbound notification log — one row per delivery attempt (email / whatsapp / sms / push).
// Populated at the transport layer (emailService / whatsappService / smsService) so EVERY
// send is captured, plus PUSH rows written directly for the in-app bell. `readAt` powers the
// per-user bell (unread when null). See server/services/notificationLog.ts.
export const notificationLogs = pgTable("notification_logs", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  channel: text("channel").notNull(),                 // EMAIL | WHATSAPP | SMS | PUSH
  status: text("status").notNull(),                   // SENT | FAILED
  recipient: text("recipient"),                       // email address or phone number sent to
  recipientUserId: uuid("recipient_user_id").references(() => users.id),
  recipientName: text("recipient_name"),
  eventType: text("event_type"),                      // e.g. job_card_created, otp, password_reset, sla_ack_overdue
  subject: text("subject"),                           // email subject / WA template name / sms purpose
  bodyPreview: text("body_preview"),                  // short plaintext preview of the message
  payloadJson: jsonb("payload_json"),                 // full html/text/template params for the detail view
  provider: text("provider"),                         // AWS SES SMTP | Meta WABA | ComBirds | IN_APP | DEV_MODE
  errorMessage: text("error_message"),                // failure reason when status = FAILED
  relatedEntityType: text("related_entity_type"),     // job_card | work_order | payout | ...
  relatedEntityId: text("related_entity_id"),
  oemId: uuid("oem_id").references(() => oems.id),
  readAt: timestamp("read_at"),                       // per-user in-app read state (null = unread)
  reply: text("reply"),                               // manually-logged reply/outcome (the "eye" button)
  replyAt: timestamp("reply_at"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  recipientUserIdx: index("notif_recipient_user_idx").on(table.recipientUserId),
  createdAtIdx: index("notif_created_at_idx").on(table.createdAt),
}));

export const insertNotificationLogSchema = createInsertSchema(notificationLogs).omit({ id: true, createdAt: true });
export type InsertNotificationLog = z.infer<typeof insertNotificationLogSchema>;
export type NotificationLog = typeof notificationLogs.$inferSelect;

// Admin-editable notification templates (one row per lifecycle event). Overrides the code
// defaults in server/services/notificationTemplates.ts. Email subject/body are freely editable
// (support {placeholders}); WhatsApp is a Meta-approved template NAME + language mapping (the
// body wording is approved on Meta's side, not here). Managed from the Notifications tab.
export const notificationTemplates = pgTable("notification_templates", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  eventType: text("event_type").notNull().unique(),   // job_card_acknowledged, job_card_scheduled, ...
  emailSubject: text("email_subject"),
  emailBody: text("email_body"),
  emailActive: boolean("email_active").default(true),
  whatsappTemplateName: text("whatsapp_template_name"),
  whatsappLanguage: text("whatsapp_language").default('en'),
  whatsappActive: boolean("whatsapp_active").default(true),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertNotificationTemplateSchema = createInsertSchema(notificationTemplates).omit({ id: true, updatedAt: true });
export type InsertNotificationTemplate = z.infer<typeof insertNotificationTemplateSchema>;
export type NotificationTemplate = typeof notificationTemplates.$inferSelect;

// Cluster 3 — dedup ledger for time-based appointment reminders (fire each once per job card).
// reminderKey: pre_3h | at_time. See server/services/reminderScheduler.ts.
export const jobReminders = pgTable("job_reminders", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  jobCardId: uuid("job_card_id").notNull().references(() => jobCards.id),
  reminderKey: text("reminder_key").notNull(),
  sentAt: timestamp("sent_at").defaultNow(),
}, (table) => ({
  cardReminderUq: unique("job_reminder_card_key_uq").on(table.jobCardId, table.reminderKey),
}));

export const webhookSubscriptions = pgTable("webhook_subscriptions", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  tenantScope: text("tenant_scope"),
  event: text("event").notNull(),
  targetUrl: text("target_url").notNull(),
  secret: text("secret"),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow()
});

export const idempotencyKeys = pgTable("idempotency_keys", {
  key: text("key").primaryKey(),
  firstSeenAt: timestamp("first_seen_at").defaultNow(),
  responseHash: text("response_hash")
});

// Relations
export const oemsRelations = relations(oems, ({ many }) => ({
  dealershipMappings: many(dealershipOemMapping),
  vehicleModels: many(vehicleModels),
  users: many(users),
  workOrders: many(workOrders),
  showrooms: many(showrooms),
  royaltyRules: many(oemRoyaltyRules),
  royaltyCalculations: many(oemRoyaltyCalculations)
}));

export const dealershipsRelations = relations(dealerships, ({ many }) => ({
  oemMappings: many(dealershipOemMapping),
  showrooms: many(showrooms),
  users: many(users),
  workOrders: many(workOrders)
}));

export const dealershipOemMappingRelations = relations(dealershipOemMapping, ({ one }) => ({
  dealership: one(dealerships, { fields: [dealershipOemMapping.dealershipId], references: [dealerships.id] }),
  oem: one(oems, { fields: [dealershipOemMapping.oemId], references: [oems.id] })
}));

export const showroomsRelations = relations(showrooms, ({ one, many }) => ({
  dealership: one(dealerships, { fields: [showrooms.dealershipId], references: [dealerships.id] }),
  oem: one(oems, { fields: [showrooms.oemId], references: [oems.id] }),
  salesPersons: many(salesPersons),
  users: many(users),
  workOrders: many(workOrders),
  commissionRules: many(commissionRules),
  commissions: many(commissions)
}));

export const usersRelations = relations(users, ({ one, many }) => ({
  oem: one(oems, { fields: [users.oemId], references: [oems.id] }),
  dealership: one(dealerships, { fields: [users.dealershipId], references: [dealerships.id] }),
  showroom: one(showrooms, { fields: [users.showroomId], references: [showrooms.id] }),
  createdWorkOrders: many(workOrders),
  approvedJobCards: many(jobCards),
  auditLogs: many(auditLogs),
  approvals: many(approvals)
}));

export const partnersRelations = relations(partners, ({ many }) => ({
  members: many(partnerMembers),
  allocations: many(allocations),
  pricingRules: many(pricingRules),
  workOrders: many(workOrders),
  jobCards: many(jobCards),
  payouts: many(payouts)
}));

export const vehicleModelsRelations = relations(vehicleModels, ({ one, many }) => ({
  oem: one(oems, { fields: [vehicleModels.oemId], references: [oems.id] }),
  variants: many(vehicleVariants),
  workOrders: many(workOrders),
  pricingRules: many(pricingRules)
}));

export const vehicleVariantsRelations = relations(vehicleVariants, ({ one, many }) => ({
  model: one(vehicleModels, { fields: [vehicleVariants.modelId], references: [vehicleModels.id] }),
  workOrders: many(workOrders),
  pricingRules: many(pricingRules)
}));

export const workOrdersRelations = relations(workOrders, ({ one, many }) => ({
  oem: one(oems, { fields: [workOrders.oemId], references: [oems.id] }),
  dealership: one(dealerships, { fields: [workOrders.dealershipId], references: [dealerships.id] }),
  showroom: one(showrooms, { fields: [workOrders.showroomId], references: [showrooms.id] }),
  createdBy: one(users, { fields: [workOrders.createdByUserId], references: [users.id] }),
  vehicleModel: one(vehicleModels, { fields: [workOrders.vehicleModelId], references: [vehicleModels.id] }),
  vehicleVariant: one(vehicleVariants, { fields: [workOrders.vehicleVariantId], references: [vehicleVariants.id] }),
  service: one(services, { fields: [workOrders.serviceId], references: [services.id] }),
  salesPerson: one(salesPersons, { fields: [workOrders.salesPersonId], references: [salesPersons.id] }),
  assignedPartner: one(partners, { fields: [workOrders.assignedPartnerId], references: [partners.id] }),
  jobCards: many(jobCards)
}));

export const jobCardsRelations = relations(jobCards, ({ one, many }) => ({
  workOrder: one(workOrders, { fields: [jobCards.workOrderId], references: [workOrders.id] }),
  partner: one(partners, { fields: [jobCards.partnerId], references: [partners.id] }),
  approvedBy: one(users, { fields: [jobCards.approvedByUserId], references: [users.id] }),
  media: many(jobCardMedia),
  approvals: many(approvals),
  payouts: many(payouts),
  commissions: many(commissions)
}));

// Insert and Select Schemas
export const insertOemSchema = createInsertSchema(oems).omit({ id: true, createdAt: true, updatedAt: true });
export const selectOemSchema = createSelectSchema(oems);
export type InsertOem = z.infer<typeof insertOemSchema>;
export type Oem = z.infer<typeof selectOemSchema>;

export const insertDealershipSchema = createInsertSchema(dealerships).omit({ id: true, createdAt: true, updatedAt: true });
export const selectDealershipSchema = createSelectSchema(dealerships);
export type InsertDealership = z.infer<typeof insertDealershipSchema>;
export type Dealership = z.infer<typeof selectDealershipSchema>;

export const insertDealershipOemMappingSchema = createInsertSchema(dealershipOemMapping).omit({ id: true, createdAt: true, updatedAt: true });
export const selectDealershipOemMappingSchema = createSelectSchema(dealershipOemMapping);
export type InsertDealershipOemMapping = z.infer<typeof insertDealershipOemMappingSchema>;
export type DealershipOemMapping = z.infer<typeof selectDealershipOemMappingSchema>;

export const insertShowroomSchema = createInsertSchema(showrooms).omit({ id: true, createdAt: true, updatedAt: true });
export const selectShowroomSchema = createSelectSchema(showrooms);
export type InsertShowroom = z.infer<typeof insertShowroomSchema>;
export type Showroom = z.infer<typeof selectShowroomSchema>;

export const insertUserSchema = createInsertSchema(users).omit({ id: true, createdAt: true, updatedAt: true });
export const selectUserSchema = createSelectSchema(users);
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = z.infer<typeof selectUserSchema>;

export const insertPartnerStaffAssignmentSchema = createInsertSchema(partnerStaffAssignments).omit({ id: true, createdAt: true, updatedAt: true });
export const selectPartnerStaffAssignmentSchema = createSelectSchema(partnerStaffAssignments);
export type InsertPartnerStaffAssignment = z.infer<typeof insertPartnerStaffAssignmentSchema>;
export type PartnerStaffAssignment = z.infer<typeof selectPartnerStaffAssignmentSchema>;

export const insertOtpVerificationSchema = createInsertSchema(otpVerifications).omit({ id: true, createdAt: true });
export const selectOtpVerificationSchema = createSelectSchema(otpVerifications);
export type InsertOtpVerification = z.infer<typeof insertOtpVerificationSchema>;
export type OtpVerification = z.infer<typeof selectOtpVerificationSchema>;

export const insertServiceCategorySchema = createInsertSchema(serviceCategories).omit({ id: true, createdAt: true, updatedAt: true });
export const selectServiceCategorySchema = createSelectSchema(serviceCategories);
export type InsertServiceCategory = z.infer<typeof insertServiceCategorySchema>;
export type ServiceCategory = z.infer<typeof selectServiceCategorySchema>;

export const insertWorkOrderSchema = createInsertSchema(workOrders).omit({ 
  id: true, 
  createdAt: true, 
  updatedAt: true,
  createdByUserId: true // Frontend doesn't send this, backend sets it
});
export const selectWorkOrderSchema = createSelectSchema(workOrders);
export type InsertWorkOrder = z.infer<typeof insertWorkOrderSchema>;
export type WorkOrder = z.infer<typeof selectWorkOrderSchema>;

export const insertJobCardSchema = createInsertSchema(jobCards).omit({ id: true, createdAt: true, updatedAt: true });
export const selectJobCardSchema = createSelectSchema(jobCards);
export type InsertJobCard = z.infer<typeof insertJobCardSchema>;
export type JobCard = z.infer<typeof selectJobCardSchema>;

// Partner Service Categories (many-to-many mapping)
export const partnerServiceCategories = pgTable("partner_service_categories", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  partnerId: uuid("partner_id").references(() => partners.id, { onDelete: 'cascade' }).notNull(),
  serviceCategoryId: uuid("service_category_id").references(() => serviceCategories.id, { onDelete: 'cascade' }).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  // Unique constraint to prevent duplicate mappings
  uniqueMapping: unique().on(table.partnerId, table.serviceCategoryId),
}));

// Partner Brands (many-to-many mapping)
export const partnerBrands = pgTable("partner_brands", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  partnerId: uuid("partner_id").references(() => partners.id, { onDelete: 'cascade' }).notNull(),
  brandId: uuid("brand_id").references(() => brands.id, { onDelete: 'cascade' }).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  // Unique constraint to prevent duplicate mappings
  uniqueMapping: unique().on(table.partnerId, table.brandId),
}));

export const insertPartnerSchema = createInsertSchema(partners).omit({ id: true, createdAt: true, updatedAt: true });
export const selectPartnerSchema = createSelectSchema(partners);
export type InsertPartner = z.infer<typeof insertPartnerSchema>;
export type Partner = z.infer<typeof selectPartnerSchema>;

// Partner Showroom Mapping schemas
export const insertPartnerShowroomMappingSchema = createInsertSchema(partnerShowroomMapping).omit({ id: true, createdAt: true, updatedAt: true });
export const selectPartnerShowroomMappingSchema = createSelectSchema(partnerShowroomMapping);
export type InsertPartnerShowroomMapping = z.infer<typeof insertPartnerShowroomMappingSchema>;
export type PartnerShowroomMapping = z.infer<typeof selectPartnerShowroomMappingSchema>;

// Partner Service Category schemas
export const insertPartnerServiceCategorySchema = createInsertSchema(partnerServiceCategories).omit({ id: true, createdAt: true });
export const selectPartnerServiceCategorySchema = createSelectSchema(partnerServiceCategories);
export type InsertPartnerServiceCategory = z.infer<typeof insertPartnerServiceCategorySchema>;
export type PartnerServiceCategory = z.infer<typeof selectPartnerServiceCategorySchema>;

// Partner Brand schemas
export const insertPartnerBrandSchema = createInsertSchema(partnerBrands).omit({ id: true, createdAt: true });
export const selectPartnerBrandSchema = createSelectSchema(partnerBrands);
export type InsertPartnerBrand = z.infer<typeof insertPartnerBrandSchema>;
export type PartnerBrand = z.infer<typeof selectPartnerBrandSchema>;

export const insertPricingRuleSchema = createInsertSchema(pricingRules).omit({ id: true, createdAt: true, updatedAt: true }).extend({
  effectiveFrom: z.string().or(z.date()).transform((val) => typeof val === 'string' ? new Date(val) : val),
  effectiveTo: z.string().or(z.date()).transform((val) => val ? (typeof val === 'string' ? new Date(val) : val) : null).optional(),
  // Accept the payout/price as a number or string (number inputs may send a number) → store as string.
  priceAmount: z.union([z.string(), z.number()]).transform((v) => String(v)),

  // Preserve UUID validation while handling empty strings properly
  serviceCategoryId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()),
  serviceId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()),
  dealershipId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()),
  detailerId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()),
  partnerId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()),
  scopeId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()),
  vehicleVariantId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()),
  vehicleModelId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()), // Optional for DETAILER_PRICING
  staffUserId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()),
  billingEntityId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()),
  showroomId: z.preprocess((v) => v === "" ? undefined : v, z.string().uuid().optional()),
}).refine(
  (data) => {
    // DEALERSHIP_PRICING requires dealershipId, serviceId, vehicleModelId
    if (data.pricingType === "DEALERSHIP_PRICING") {
      return data.dealershipId && data.serviceId && data.vehicleModelId;
    }
    // DETAILER_PRICING requires detailerId, serviceCategoryId (NO vehicle model needed)
    if (data.pricingType === "DETAILER_PRICING") {
      return data.detailerId && data.serviceCategoryId;
    }
    // PARTNER_PRICING requires partnerId, scope, scopeId, serviceId, vehicleModelId
    if (data.pricingType === "PARTNER_PRICING") {
      return data.partnerId && data.scope && data.scopeId && data.serviceId && data.vehicleModelId;
    }
    // STAFF_PRICING requires staffUserId, billingEntityType, showroomId, serviceId
    // (per individual service, no vehicle model). billingEntityId required only for PARTNER.
    if (data.pricingType === "STAFF_PRICING") {
      if (!data.staffUserId || !data.billingEntityType || !data.showroomId || !data.serviceId) return false;
      if (data.billingEntityType === "PARTNER" && !data.billingEntityId) return false;
      return true;
    }
    return true;
  },
  {
    message: "Required fields missing for selected pricing type",
    path: ["pricingType"],
  }
);
export const selectPricingRuleSchema = createSelectSchema(pricingRules);
export type InsertPricingRule = z.infer<typeof insertPricingRuleSchema>;
export type PricingRule = z.infer<typeof selectPricingRuleSchema>;

// Payout schemas
export const insertPayoutSchema = createInsertSchema(payouts).omit({ id: true, createdAt: true });
export const selectPayoutSchema = createSelectSchema(payouts);
export type InsertPayout = z.infer<typeof insertPayoutSchema>;
export type Payout = z.infer<typeof selectPayoutSchema>;

export const insertJobCardPayoutLineSchema = createInsertSchema(jobCardPayoutLines).omit({ id: true, createdAt: true, updatedAt: true });
export const selectJobCardPayoutLineSchema = createSelectSchema(jobCardPayoutLines);
export type InsertJobCardPayoutLine = z.infer<typeof insertJobCardPayoutLineSchema>;
export type JobCardPayoutLine = z.infer<typeof selectJobCardPayoutLineSchema>;

// OEM Royalty schemas
export const insertOemRoyaltyRuleSchema = createInsertSchema(oemRoyaltyRules).omit({ 
  id: true, 
  createdAt: true, 
  updatedAt: true,
  createdBy: true,
  updatedBy: true
}).extend({
  effectiveFrom: z.string().or(z.date()).transform((val) => typeof val === 'string' ? new Date(val) : val).optional(),
  effectiveTo: z.string().or(z.date()).transform((val) => typeof val === 'string' ? new Date(val) : val).optional()
});
export const selectOemRoyaltyRuleSchema = createSelectSchema(oemRoyaltyRules);
export type InsertOemRoyaltyRule = z.infer<typeof insertOemRoyaltyRuleSchema>;
export type OemRoyaltyRule = z.infer<typeof selectOemRoyaltyRuleSchema>;

export const insertOemRoyaltyCalculationSchema = createInsertSchema(oemRoyaltyCalculations).omit({ 
  id: true, 
  createdAt: true,
  calculatedAt: true
});
export const selectOemRoyaltyCalculationSchema = createSelectSchema(oemRoyaltyCalculations);
export type InsertOemRoyaltyCalculation = z.infer<typeof insertOemRoyaltyCalculationSchema>;
export type OemRoyaltyCalculation = z.infer<typeof selectOemRoyaltyCalculationSchema>;

// Commission schemas  
export const insertCommissionSchema = createInsertSchema(commissions).omit({ id: true, createdAt: true });
export const selectCommissionSchema = createSelectSchema(commissions);
export type InsertCommission = z.infer<typeof insertCommissionSchema>;
export type Commission = z.infer<typeof selectCommissionSchema>;

// Payout settlement schemas
export const payoutSettlementSchema = z.object({
  paymentReference: z.string().min(1, "Payment reference is required"),
  settledAt: z.string().or(z.date()).transform((val) => typeof val === 'string' ? new Date(val) : val),
});
export type PayoutSettlement = z.infer<typeof payoutSettlementSchema>;

export const insertCommissionRuleSchema = createInsertSchema(commissionRules).omit({
  id: true,
  createdAt: true,
  updatedAt: true
}).refine(
  (data) => {
    // Exactly one of oemId, dealershipId, or showroomId must be provided
    const organizationLevels = [data.oemId, data.dealershipId, data.showroomId].filter(Boolean);
    return organizationLevels.length === 1;
  },
  {
    message: "Exactly one of OEM, Dealership, or Showroom must be selected",
    path: ["organizationLevel"]
  }
).refine(
  (data) => {
    // Only one of serviceId or serviceCategoryId can be provided
    const serviceSelections = [data.serviceId, data.serviceCategoryId].filter(Boolean);
    return serviceSelections.length <= 1;
  },
  {
    message: "Cannot specify both specific service and service category",
    path: ["serviceSelection"]
  }
);
export const selectCommissionRuleSchema = createSelectSchema(commissionRules);
export type InsertCommissionRule = z.infer<typeof insertCommissionRuleSchema>;
export type CommissionRule = z.infer<typeof selectCommissionRuleSchema>;

export const insertVehicleModelSchema = createInsertSchema(vehicleModels).omit({ id: true, createdAt: true, updatedAt: true });
export const selectVehicleModelSchema = createSelectSchema(vehicleModels);
export type InsertVehicleModel = z.infer<typeof insertVehicleModelSchema>;
export type VehicleModel = z.infer<typeof selectVehicleModelSchema>;

export const insertVehicleVariantSchema = createInsertSchema(vehicleVariants).omit({ id: true, createdAt: true, updatedAt: true });
export const selectVehicleVariantSchema = createSelectSchema(vehicleVariants);
export type InsertVehicleVariant = z.infer<typeof insertVehicleVariantSchema>;
export type VehicleVariant = z.infer<typeof selectVehicleVariantSchema>;

export const insertServiceSchema = createInsertSchema(services).omit({ id: true, createdAt: true, updatedAt: true });
export const selectServiceSchema = createSelectSchema(services);
export type InsertService = z.infer<typeof insertServiceSchema>;
export type Service = z.infer<typeof selectServiceSchema>;

export const insertBrandSchema = createInsertSchema(brands).omit({ id: true, createdAt: true, updatedAt: true });
export const selectBrandSchema = createSelectSchema(brands);
export type InsertBrand = z.infer<typeof insertBrandSchema>;
export type Brand = z.infer<typeof selectBrandSchema>;

export const insertWhatsappTemplateSchema = createInsertSchema(whatsappTemplates).omit({ id: true, createdAt: true, updatedAt: true });
export const selectWhatsappTemplateSchema = createSelectSchema(whatsappTemplates);
export type InsertWhatsappTemplate = z.infer<typeof insertWhatsappTemplateSchema>;
export type WhatsappTemplate = z.infer<typeof selectWhatsappTemplateSchema>;

export const insertRawMaterialSchema = createInsertSchema(rawMaterials).omit({ id: true, createdAt: true, updatedAt: true });
export const selectRawMaterialSchema = createSelectSchema(rawMaterials);
export type InsertRawMaterial = z.infer<typeof insertRawMaterialSchema>;
export type RawMaterial = z.infer<typeof selectRawMaterialSchema>;

export const insertServiceRawMaterialSchema = createInsertSchema(serviceRawMaterials).omit({ id: true, createdAt: true });
export const selectServiceRawMaterialSchema = createSelectSchema(serviceRawMaterials);
export type InsertServiceRawMaterial = z.infer<typeof insertServiceRawMaterialSchema>;
export type ServiceRawMaterial = z.infer<typeof selectServiceRawMaterialSchema>;

// OEM Royalty Relations
export const oemRoyaltyRulesRelations = relations(oemRoyaltyRules, ({ one, many }) => ({
  oem: one(oems, { fields: [oemRoyaltyRules.oemId], references: [oems.id] }),
  createdByUser: one(users, { fields: [oemRoyaltyRules.createdBy], references: [users.id] }),
  updatedByUser: one(users, { fields: [oemRoyaltyRules.updatedBy], references: [users.id] }),
  calculations: many(oemRoyaltyCalculations)
}));

export const oemRoyaltyCalculationsRelations = relations(oemRoyaltyCalculations, ({ one }) => ({
  workOrder: one(workOrders, { fields: [oemRoyaltyCalculations.workOrderId], references: [workOrders.id] }),
  oem: one(oems, { fields: [oemRoyaltyCalculations.oemId], references: [oems.id] }),
  royaltyRule: one(oemRoyaltyRules, { fields: [oemRoyaltyCalculations.royaltyRuleId], references: [oemRoyaltyRules.id] })
}));

// Knowledge Hub Enums
export const knowledgeHubCategoryEnum = pgEnum('knowledge_hub_category', [
  'KNOWLEDGE_BASE',
  'OFFERS',
  'COMMUNICATION',
  'TRAINING',
  'MARKETING'
]);

export const knowledgeHubContentTypeEnum = pgEnum('knowledge_hub_content_type', [
  'PDF',
  'IMAGE',
  'VIDEO',
  'YOUTUBE',
  'DOCUMENT',
  'LINK'
]);

export const knowledgeHubApplicableToEnum = pgEnum('knowledge_hub_applicable_to', [
  'DETAILER',
  'INSTALLER',
  'SHOWROOM',
  'DEALERSHIP',
  'OEM',
  'ALL'
]);

// Knowledge Hub Table
export const knowledgeHub = pgTable("knowledge_hub", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title").notNull(),
  category: knowledgeHubCategoryEnum("category").notNull(),
  contentType: knowledgeHubContentTypeEnum("content_type").notNull(),
  fileUrl: text("file_url"), // For uploaded files (stored in object storage)
  externalLink: text("external_link"), // For YouTube/external links
  applicableTo: knowledgeHubApplicableToEnum("applicable_to").array().notNull(), // Multi-select
  description: text("description"),
  isActive: boolean("is_active").default(true).notNull(),
  viewCount: integer("view_count").default(0).notNull(),
  createdBy: uuid("created_by").notNull().references(() => users.id),
  oemId: uuid("oem_id").references(() => oems.id), // For multi-tenant support
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow()
});

// Knowledge Hub Relations
export const knowledgeHubRelations = relations(knowledgeHub, ({ one }) => ({
  creator: one(users, { fields: [knowledgeHub.createdBy], references: [users.id] }),
  oem: one(oems, { fields: [knowledgeHub.oemId], references: [oems.id] })
}));

// Brand Relations
export const brandsRelations = relations(brands, ({ many }) => ({
  rawMaterials: many(rawMaterials),
  whatsappTemplates: many(whatsappTemplates)
}));

// WhatsApp Templates Relations
export const whatsappTemplatesRelations = relations(whatsappTemplates, ({ one }) => ({
  brand: one(brands, { fields: [whatsappTemplates.brandId], references: [brands.id] })
}));

// Raw Materials Relations
export const rawMaterialsRelations = relations(rawMaterials, ({ one, many }) => ({
  brand: one(brands, { fields: [rawMaterials.brandId], references: [brands.id] }),
  serviceLinks: many(serviceRawMaterials)
}));

// Service Raw Materials Relations
export const serviceRawMaterialsRelations = relations(serviceRawMaterials, ({ one }) => ({
  service: one(services, { fields: [serviceRawMaterials.serviceId], references: [services.id] }),
  rawMaterial: one(rawMaterials, { fields: [serviceRawMaterials.rawMaterialId], references: [rawMaterials.id] })
}));

// Knowledge Hub Schemas
export const insertKnowledgeHubSchema = createInsertSchema(knowledgeHub).omit({ 
  id: true, 
  createdAt: true, 
  updatedAt: true,
  viewCount: true
});
export const selectKnowledgeHubSchema = createSelectSchema(knowledgeHub);
export type InsertKnowledgeHub = z.infer<typeof insertKnowledgeHubSchema>;
export type KnowledgeHub = z.infer<typeof selectKnowledgeHubSchema>;

// System Settings Table — stores global key/value configuration for the platform
export const systemSettings = pgTable("system_settings", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  key: text("key").notNull().unique(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at").defaultNow()
});

export const insertSystemSettingSchema = createInsertSchema(systemSettings).omit({ id: true, updatedAt: true });
export type InsertSystemSetting = z.infer<typeof insertSystemSettingSchema>;
export type SystemSetting = typeof systemSettings.$inferSelect;

// ---------------------------------------------------------------------------
// Notification engine (server/services/notify). Engine-owned tables: nothing else writes here.
// ---------------------------------------------------------------------------

// Outbox: every message the engine decides to send is one row. Workers claim rows with
// FOR UPDATE SKIP LOCKED, so several ticks / processes can drain it at once without
// double-sending. dedupKey makes enqueueing idempotent (event path + reconcile path + retries).
// status: PENDING → SENDING → SENT | SKIPPED | DEAD (after maxAttempts failures).
export const notifyOutbox = pgTable("notify_outbox", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  dedupKey: text("dedup_key").notNull().unique(),
  ruleId: text("rule_id").notNull(),
  eventType: text("event_type").notNull(),
  entityType: text("entity_type").notNull(),          // job_card | work_order
  entityId: text("entity_id").notNull(),
  channel: text("channel").notNull(),                 // EMAIL | WHATSAPP | PUSH
  recipientUserId: uuid("recipient_user_id"),
  recipientName: text("recipient_name"),
  recipientAddress: text("recipient_address"),        // email / phone (for non-user contacts like the customer)
  payload: jsonb("payload").notNull(),                // rendered title/body/template + guard
  status: text("status").notNull().default("PENDING"),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(5),
  nextAttemptAt: timestamp("next_attempt_at").notNull().defaultNow(),
  lockedUntil: timestamp("locked_until"),
  lastError: text("last_error"),
  sentAt: timestamp("sent_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => ({
  dueIdx: index("notify_outbox_due_idx").on(t.status, t.nextAttemptAt),
  entityIdx: index("notify_outbox_entity_idx").on(t.entityType, t.entityId),
}));
export type NotifyOutboxRow = typeof notifyOutbox.$inferSelect;

// Last status the engine has seen per entity, and since when. Gives every rule a reliable
// "T = entered this status" anchor without adding columns to job_cards / work_orders.
export const notifyEntityState = pgTable("notify_entity_state", {
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id").notNull(),
  status: text("status").notNull(),
  since: timestamp("since").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => ({
  pk: unique("notify_entity_state_pk").on(t.entityType, t.entityId),
}));

// Rule overrides for the notification engine. A row either replaces a code default with the
// same id, adds a new rule, or (enabled=false) switches one off. Editable at runtime via
// /api/notify/rules — no deploy needed to change a status, channel, recipient or message.
export const notifyRules = pgTable("notify_rules", {
  id: text("id").primaryKey(),
  rule: jsonb("rule"),                                // full rule JSON (null = keep the default, only toggle enabled)
  enabled: boolean("enabled").notNull().default(true),
  updatedBy: uuid("updated_by"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// WhatsApp consent per phone (notification engine). One opt-out message per phone, ever.
// status: CONSENT_SENDING → CONSENT_SENT → OPTED_IN | OPTED_OUT. OPTED_OUT stops WhatsApp only
// (email / in-app keep going); no reply keeps WhatsApp on as usual.
export const notifyContactPrefs = pgTable("notify_contact_prefs", {
  phone: text("phone").primaryKey(),                  // normalised, e.g. 918871074581
  status: text("status").notNull(),
  consentSentAt: timestamp("consent_sent_at"),
  repliedAt: timestamp("replied_at"),
  reply: text("reply"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type NotifyContactPref = typeof notifyContactPrefs.$inferSelect;
