import type { BusinessHoursWindow, ServiceOffering } from "../types/index.js";

export interface TradePreset {
  id: string;
  label: string;
  industryPack: string;
  industryLabel: string;
  openingHours: BusinessHoursWindow;
  greeting: string;
  services: ServiceOffering[];
  postcodeRequired: boolean;
  emergencyCalloutFeeGbp?: number;
  emergencyCalloutDisclosure?: string;
}

const WEEKDAYS = [1, 2, 3, 4, 5];
const WEEKDAYS_SAT = [1, 2, 3, 4, 5, 6];

export const TRADE_PRESETS: TradePreset[] = [
  {
    id: "heating-plumbing",
    label: "Heating & Plumbing",
    industryPack: "hvac-uk",
    industryLabel: "Heating & Plumbing",
    openingHours: { days: WEEKDAYS, start: "08:00", end: "18:00" },
    greeting:
      "Hello, you're through to {{companyName}}'s AI receptionist, and this call is recorded for quality. How can I help today?",
    postcodeRequired: true,
    emergencyCalloutFeeGbp: 95,
    emergencyCalloutDisclosure:
      "Our urgent call-out rate is £95 for the first hour. Would you like me to put you straight through?",
    services: [
      { id: "boiler-service", name: "Annual Boiler Service", durationMinutes: 60, fixedPriceGbp: 85 },
      { id: "cp12", name: "Landlord Gas Safety Certificate (CP12)", durationMinutes: 60, fixedPriceGbp: 75 },
      {
        id: "boiler-breakdown",
        name: "Boiler Breakdown Diagnostic",
        durationMinutes: 90,
        fixedPriceGbp: 85,
        urgentEligible: true,
      },
      {
        id: "burst-pipe",
        name: "Emergency Leak / Burst Pipe",
        durationMinutes: 90,
        fixedPriceGbp: 95,
        urgentEligible: true,
      },
      {
        id: "new-boiler-quote",
        name: "New Boiler Quote Survey",
        durationMinutes: 60,
        fixedPriceGbp: 0,
        priceNote: "Free no-obligation quote",
      },
    ],
  },
  {
    id: "hair-barber",
    label: "Hair & Barber Shop",
    industryPack: "salon-uk",
    industryLabel: "Hair & Barber Shop",
    openingHours: { days: WEEKDAYS_SAT, start: "09:00", end: "18:00" },
    greeting:
      "Hello, you're through to {{companyName}}, and this call is recorded. How can I help with your booking today?",
    postcodeRequired: false,
    services: [
      { id: "gents-cut", name: "Gents Cut", durationMinutes: 30, fixedPriceGbp: 18 },
      { id: "ladies-cut", name: "Ladies Cut & Finish", durationMinutes: 45, fixedPriceGbp: 35 },
      { id: "cut-blow", name: "Cut & Blow Dry", durationMinutes: 60, fixedPriceGbp: 42 },
      { id: "colour", name: "Full Head Colour", durationMinutes: 90, fixedPriceGbp: 65 },
      { id: "beard-trim", name: "Beard Trim", durationMinutes: 20, fixedPriceGbp: 12 },
    ],
  },
  {
    id: "garage-mot",
    label: "Garage & MOT",
    industryPack: "garage-uk",
    industryLabel: "Garage & MOT",
    openingHours: { days: WEEKDAYS_SAT, start: "08:00", end: "17:30" },
    greeting:
      "Hello, you're through to {{companyName}}, and this call is recorded. How can I help with your vehicle today?",
    postcodeRequired: false,
    services: [
      { id: "mot", name: "MOT Test", durationMinutes: 60, fixedPriceGbp: 45 },
      { id: "interim-service", name: "Interim Service", durationMinutes: 90, fixedPriceGbp: 129 },
      { id: "full-service", name: "Full Service", durationMinutes: 150, fixedPriceGbp: 199 },
      { id: "diagnostics", name: "Diagnostics Check", durationMinutes: 60, fixedPriceGbp: 65 },
      { id: "brake-check", name: "Brake Inspection", durationMinutes: 45, fixedPriceGbp: 40 },
    ],
  },
  {
    id: "dental-clinic",
    label: "Dental / Clinic",
    industryPack: "dental-uk",
    industryLabel: "Dental / Clinic",
    openingHours: { days: WEEKDAYS, start: "08:30", end: "17:30" },
    greeting:
      "Hello, you're through to {{companyName}}, and this call is recorded. How can I help with your appointment today?",
    postcodeRequired: false,
    services: [
      { id: "checkup", name: "Dental Check-up", durationMinutes: 20, fixedPriceGbp: 45 },
      { id: "hygienist", name: "Hygienist Appointment", durationMinutes: 30, fixedPriceGbp: 65 },
      { id: "emergency", name: "Emergency Appointment", durationMinutes: 20, fixedPriceGbp: 75, urgentEligible: true },
      {
        id: "new-patient",
        name: "New Patient Consultation",
        durationMinutes: 30,
        fixedPriceGbp: 55,
      },
    ],
  },
  {
    id: "electrician",
    label: "Electrician",
    industryPack: "general-business",
    industryLabel: "Electrician",
    openingHours: { days: WEEKDAYS, start: "08:00", end: "18:00" },
    greeting:
      "Hello, you're through to {{companyName}}'s AI receptionist, and this call is recorded for quality. How can I help today?",
    postcodeRequired: true,
    emergencyCalloutFeeGbp: 90,
    emergencyCalloutDisclosure:
      "Our urgent call-out rate is £90 for the first hour. Would you like me to put you straight through?",
    services: [
      { id: "eicr", name: "Electrical Safety Check (EICR)", durationMinutes: 120, fixedPriceGbp: 180 },
      { id: "fault-find", name: "Fault Finding Visit", durationMinutes: 60, fixedPriceGbp: 85, urgentEligible: true },
      { id: "consumer-unit", name: "Consumer Unit Quote", durationMinutes: 45, fixedPriceGbp: 0, priceNote: "Free quote" },
      { id: "socket-light", name: "Socket or Light Fitting", durationMinutes: 60, fixedPriceGbp: 75 },
      { id: "ev-charger", name: "EV Charger Survey", durationMinutes: 45, fixedPriceGbp: 0, priceNote: "Free survey" },
    ],
  },
  {
    id: "solicitor",
    label: "Solicitor / Legal Practice",
    industryPack: "legal-uk",
    industryLabel: "Solicitor / Legal Practice",
    openingHours: { days: WEEKDAYS, start: "09:00", end: "17:30" },
    greeting:
      "Hello, you're through to {{companyName}}, and this call is recorded. How can I help today?",
    postcodeRequired: false,
    services: [
      { id: "consult", name: "Initial Consultation", durationMinutes: 30, fixedPriceGbp: 0, priceNote: "Confirmed by the firm" },
      { id: "conveyancing", name: "Conveyancing Enquiry", durationMinutes: 20, fixedPriceGbp: 0, priceNote: "Quote on request" },
      { id: "wills", name: "Wills & Probate", durationMinutes: 30, fixedPriceGbp: 0, priceNote: "Quote on request" },
    ],
  },
  {
    id: "estate-agent",
    label: "Estate / Letting Agent",
    industryPack: "estate-agent-uk",
    industryLabel: "Estate / Letting Agent",
    openingHours: { days: WEEKDAYS_SAT, start: "09:00", end: "18:00" },
    greeting:
      "Hello, you're through to {{companyName}}, and this call is recorded. How can I help today?",
    postcodeRequired: false,
    services: [
      { id: "viewing", name: "Property Viewing", durationMinutes: 30, fixedPriceGbp: 0, priceNote: "Free to book" },
      { id: "valuation", name: "Sales Valuation", durationMinutes: 45, fixedPriceGbp: 0, priceNote: "Free valuation" },
      { id: "lettings", name: "Lettings Enquiry", durationMinutes: 20, fixedPriceGbp: 0, priceNote: "No charge" },
    ],
  },
  {
    id: "restaurant",
    label: "Restaurant / Cafe",
    industryPack: "general-business",
    industryLabel: "Restaurant / Cafe",
    openingHours: { days: [2, 3, 4, 5, 6, 0], start: "12:00", end: "22:00" },
    greeting:
      "Hello, you're through to {{companyName}}, and this call is recorded. How can I help today?",
    postcodeRequired: false,
    services: [
      { id: "table", name: "Table Reservation", durationMinutes: 90, fixedPriceGbp: 0, priceNote: "No booking fee" },
      { id: "takeaway", name: "Takeaway Collection", durationMinutes: 20, fixedPriceGbp: 0, priceNote: "Pay on collection" },
      { id: "private-hire", name: "Private Hire Enquiry", durationMinutes: 30, fixedPriceGbp: 0, priceNote: "Quote on request" },
    ],
  },
  {
    id: "cleaner",
    label: "Cleaning Company",
    industryPack: "general-business",
    industryLabel: "Cleaning Company",
    openingHours: { days: WEEKDAYS_SAT, start: "08:00", end: "18:00" },
    greeting:
      "Hello, you're through to {{companyName}}, and this call is recorded. How can I help today?",
    postcodeRequired: false,
    services: [
      { id: "regular-clean", name: "Regular Clean", durationMinutes: 120, fixedPriceGbp: 48 },
      { id: "deep-clean", name: "Deep Clean", durationMinutes: 180, fixedPriceGbp: 140 },
      { id: "end-of-tenancy", name: "End of Tenancy Clean", durationMinutes: 240, fixedPriceGbp: 195 },
    ],
  },
  {
    id: "clinic",
    label: "Clinic / Therapy Practice",
    industryPack: "general-business",
    industryLabel: "Clinic / Therapy Practice",
    openingHours: { days: WEEKDAYS, start: "08:30", end: "18:00" },
    greeting:
      "Hello, you're through to {{companyName}}, and this call is recorded. How can I help today?",
    postcodeRequired: false,
    services: [
      { id: "consult", name: "New Patient Consultation", durationMinutes: 30, fixedPriceGbp: 55 },
      { id: "follow-up", name: "Follow-up Appointment", durationMinutes: 20, fixedPriceGbp: 40 },
      { id: "urgent", name: "Urgent Same-Day Appointment", durationMinutes: 20, fixedPriceGbp: 70, urgentEligible: true },
    ],
  },
  {
    id: "general-shop",
    label: "General Local Shop",
    industryPack: "general-business",
    industryLabel: "General Local Shop",
    openingHours: { days: WEEKDAYS_SAT, start: "09:00", end: "17:30" },
    greeting:
      "Hello, you're through to {{companyName}}, and this call is recorded. How can I help today?",
    postcodeRequired: false,
    services: [
      { id: "general-enquiry", name: "General Enquiry", durationMinutes: 15, fixedPriceGbp: 0, priceNote: "No charge" },
      { id: "appointment", name: "In-Store Appointment", durationMinutes: 30, fixedPriceGbp: 0, priceNote: "Free to book" },
      { id: "callback", name: "Callback Request", durationMinutes: 15, fixedPriceGbp: 0, priceNote: "No charge" },
    ],
  },
];

export function findPreset(raw: unknown): TradePreset | undefined {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!value) return undefined;
  const exact = TRADE_PRESETS.find(
    (preset) =>
      preset.id === value ||
      preset.label.toLowerCase() === value ||
      preset.industryLabel.toLowerCase() === value
  );
  if (exact) return exact;
  const packMatches = TRADE_PRESETS.filter((preset) => preset.industryPack === value);
  return packMatches.length === 1 ? packMatches[0] : undefined;
}

export function defaultPreset(): TradePreset {
  return TRADE_PRESETS[TRADE_PRESETS.length - 1];
}
