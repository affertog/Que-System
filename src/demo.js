// Fictional employers for trying the system out. PIN for all of them: 1234.
// [name, booth, short description, job openings]
const DEMO = [
  ['Harbourfront Logistics', 'A01', 'Regional freight and warehousing operator running port-side distribution hubs.', ['Warehouse Supervisor', 'Logistics Coordinator', 'Forklift Driver']],
  ['Lion City Healthcare', 'A02', 'Network of polyclinics and day-surgery centres across the island.', ['Staff Nurse', 'Patient Service Associate', 'Pharmacy Technician']],
  ['Merlion Bank', 'A03', 'Retail and SME bank with a growing digital banking arm.', ['Relationship Manager', 'Customer Service Officer', 'Data Analyst']],
  ['Changi Air Services', 'A04', 'Ground handling and passenger services for airlines at the airport.', ['Passenger Service Agent', 'Ramp Officer', 'Cargo Executive']],
  ['Orchard Retail Group', 'A05', 'Fashion and lifestyle retailer with 40 stores and an online shop.', ['Retail Assistant', 'Store Manager', 'Visual Merchandiser']],
  ['Kallang Engineering', 'B01', 'Building services engineering for commercial and public projects.', ['M&E Engineer', 'Project Coordinator', 'Draughtsperson']],
  ['Jurong Advanced Manufacturing', 'B02', 'Precision components maker for semiconductor and medical equipment.', ['Production Technician', 'Quality Engineer', 'Process Engineer']],
  ['Tanjong Hospitality', 'B03', 'Hotel group with city and resort properties across the region.', ['Front Office Executive', 'Sous Chef', 'Housekeeping Supervisor']],
  ['Bukit Data Systems', 'B04', 'IT services firm building and running cloud systems for businesses.', ['Software Engineer', 'IT Support Engineer', 'Cloud Engineer']],
  ['Marina Green Energy', 'B05', 'Solar and energy-efficiency solutions for buildings and industry.', ['Solar Technician', 'Sustainability Analyst', 'Sales Engineer']],
  ['Raffles Learning Academy', 'C01', 'Enrichment and adult-training centre for skills and certifications.', ['Course Trainer', 'Education Consultant', 'Admin Executive']],
  ['Sentosa Leisure Resorts', 'C02', 'Attractions and resort operator for families and tourists.', ['Guest Experience Host', 'Events Executive', 'Lifeguard']],
  ['Punggol Smart Facilities', 'C03', 'Facilities management for smart estates and business parks.', ['Facilities Executive', 'Building Technician', 'Security Systems Officer']],
  ['Clementi Food Industries', 'C04', 'Food manufacturer supplying supermarkets and restaurants.', ['Food Technologist', 'Production Operator', 'QA Executive']],
  ['Novena Medical Labs', 'C05', 'Clinical diagnostics laboratory serving hospitals and clinics.', ['Medical Technologist', 'Lab Assistant', 'Phlebotomist']],
  ['Tampines Security Services', 'D01', 'Manned guarding and security for malls, offices and events.', ['Security Officer', 'Senior Security Supervisor', 'Control Room Operator']],
  ['Bishan Insurance', 'D02', 'General and life insurer focused on families and small businesses.', ['Financial Consultant', 'Claims Executive', 'Underwriter']],
  ['Geylang Construction', 'D03', 'Main contractor for residential and public infrastructure projects.', ['Site Supervisor', 'Quantity Surveyor', 'Safety Coordinator']],
  ['Woodlands Transport', 'D04', 'Bus and private-hire fleet operator in the north and west.', ['Bus Captain', 'Fleet Technician', 'Operations Executive']],
  ['Pasir Ris Eldercare', 'D05', 'Nursing homes and day-care centres for seniors.', ['Care Associate', 'Therapy Aide', 'Centre Manager']],
];
module.exports = { DEMO, DEMO_PIN: '1234' };
