import { Booking, Driver, DriverConflict, BookingStatus } from '../types'
import { todayAt, futureAt, dubaiHourNow } from './utils'

const h = dubaiHourNow()

function statusFor(hour: number): BookingStatus {
  if (hour < h - 1) return 'completed'
  if (hour < h)     return 'journey_started'
  if (hour === h)   return 'on_the_way'
  return 'assigned'
}

export const MOCK_DRIVERS: Driver[] = [
  { id:'d1', name:'Ahmed Hassan',      phone:'+971501111111', vehicle_model:'Toyota Camry 2023',   vehicle_plate:'Dubai A 11111', status:'active',   zone_id:'marina'   },
  { id:'d2', name:'Khalid Rahman',     phone:'+971502222222', vehicle_model:'Hyundai Sonata 2023', vehicle_plate:'Dubai B 22222', status:'active',   zone_id:'jlt'      },
  { id:'d3', name:'Mohammed Al Farsi', phone:'+971503333333', vehicle_model:'Kia Sorento 2023',    vehicle_plate:'Dubai C 33333', status:'active',   zone_id:'downtown' },
  { id:'d4', name:'Rashid Nasser',     phone:'+971504444444', vehicle_model:'Toyota Camry 2022',   vehicle_plate:'Dubai D 44444', status:'active',   zone_id:'business' },
  { id:'d5', name:'Hamad Blooshi',     phone:'+971505555555', vehicle_model:'Nissan Altima 2023',  vehicle_plate:'Dubai E 55555', status:'active',   zone_id:'business' },
  { id:'d6', name:'Nasser Al Ameri',   phone:'+971506666666', vehicle_model:'Honda Accord 2023',   vehicle_plate:'Dubai F 66666', status:'active',   zone_id:'deira'    },
  { id:'d7', name:'Omar Badr',         phone:'+971507777777', vehicle_model:'Kia Optima 2022',     vehicle_plate:'Dubai G 77777', status:'inactive', zone_id:'jlt'      },
]

export const MOCK_BOOKINGS: Booking[] = [
  {
    id:'b1', driver_id:'d1', subscriber_id:'s1',
    status:'completed', booking_type:'recurring',
    scheduled_for: todayAt(7, 30),
    waypoints:[
      { seq:1, address:'Marina Gate 1, JBR',  lat:25.078, lng:55.133, type:'origin'      },
      { seq:2, address:'Gate Village, DIFC',  lat:25.211, lng:55.283, type:'destination' },
    ],
    driver_lat:25.211, driver_lng:55.283,
    drivers:     { name:'Ahmed Hassan',    vehicle_plate:'Dubai A 11111', vehicle_model:'Toyota Camry 2023'   },
    subscribers: { name:'Fatima Al Zaabi', phone:'+971501234567' },
  },
  {
    id:'b2', driver_id:'d2', subscriber_id:'s2',
    status:'completed', booking_type:'recurring',
    scheduled_for: todayAt(8, 0),
    waypoints:[
      { seq:1, address:'JLT Cluster A',          lat:25.069, lng:55.139, type:'origin'      },
      { seq:2, address:'Bay Square, Business Bay', lat:25.185, lng:55.263, type:'destination' },
    ],
    drivers:     { name:'Khalid Rahman',  vehicle_plate:'Dubai B 22222', vehicle_model:'Hyundai Sonata 2023' },
    subscribers: { name:'Sarah Mitchell', phone:'+971502345678' },
  },
  {
    id:'b3', driver_id:'d3', subscriber_id:'s3',
    status: statusFor(9), booking_type:'recurring',
    scheduled_for: todayAt(9, 15),
    waypoints:[
      { seq:1, address:'Palm Jumeirah Residences', lat:25.118, lng:55.138, type:'origin'      },
      { seq:2, address:'Dubai Mall, Downtown',      lat:25.197, lng:55.279, type:'destination' },
    ],
    driver_lat:25.148, driver_lng:55.195,
    drivers:     { name:'Mohammed Al Farsi', vehicle_plate:'Dubai C 33333', vehicle_model:'Kia Sorento 2023'  },
    subscribers: { name:'Ahmed Khalidi',     phone:'+971503456789' },
  },
  {
    id:'b4', driver_id:'d4', subscriber_id:'s4',
    status: statusFor(11), booking_type:'recurring',
    scheduled_for: todayAt(11, 0),
    waypoints:[
      { seq:1, address:'Downtown Dubai, Burj Khalifa', lat:25.197, lng:55.274, type:'origin'      },
      { seq:2, address:'DXB Airport Terminal 3',       lat:25.253, lng:55.365, type:'destination' },
    ],
    driver_lat:25.213, driver_lng:55.300,
    drivers:     { name:'Rashid Nasser', vehicle_plate:'Dubai D 44444', vehicle_model:'Toyota Camry 2022' },
    subscribers: { name:'Omar Rashidi',  phone:'+971504567890' },
  },
  {
    id:'b5', driver_id:null, subscriber_id:'s5',
    status:'assigned', booking_type:'recurring',
    scheduled_for: todayAt(14, 30),
    waypoints:[
      { seq:1, address:'Bay Square, Business Bay', lat:25.185, lng:55.263, type:'origin'      },
      { seq:2, address:'Gate Village, DIFC',       lat:25.211, lng:55.283, type:'destination' },
    ],
    drivers:     { name:'Hamad Blooshi', vehicle_plate:'Dubai E 55555', vehicle_model:'Nissan Altima 2023' },
    subscribers: { name:'Layla Hassan',  phone:'+971505678901' },
  },
  {
    id:'b6', driver_id:null, subscriber_id:'s6',
    status:'assigned', booking_type:'recurring',
    scheduled_for: todayAt(17, 0),
    waypoints:[
      { seq:1, address:'Arabian Ranches Community', lat:25.052, lng:55.272, type:'origin'      },
      { seq:2, address:'Dubai Mall, Downtown',      lat:25.197, lng:55.279, type:'destination' },
    ],
    subscribers: { name:'Priya Sharma', phone:'+971506789012' },
  },
  {
    id:'b7', driver_id:'d6', subscriber_id:'s7',
    status:'assigned', booking_type:'day_before',
    scheduled_for: todayAt(18, 30),
    waypoints:[
      { seq:1, address:'JBR Walk, Dubai Marina', lat:25.077, lng:55.130, type:'origin'      },
      { seq:2, address:'Marina Mall',             lat:25.075, lng:55.136, type:'destination' },
    ],
    drivers:     { name:'Nasser Al Ameri', vehicle_plate:'Dubai F 66666', vehicle_model:'Honda Accord 2023' },
    subscribers: { name:'Khalid Mansouri', phone:'+971507890123' },
  },
  {
    id:'b8', driver_id:'d1', subscriber_id:'s8',
    status:'assigned', booking_type:'recurring',
    scheduled_for: todayAt(20, 0),
    waypoints:[
      { seq:1, address:'City Walk, Al Wasl',      lat:25.191, lng:55.240, type:'origin'      },
      { seq:2, address:'Four Seasons Resort, JBR', lat:25.082, lng:55.133, type:'destination' },
    ],
    drivers:     { name:'Ahmed Hassan', vehicle_plate:'Dubai A 11111', vehicle_model:'Toyota Camry 2023' },
    subscribers: { name:'Rachel Kim',   phone:'+971508901234' },
  },

  // ── Upcoming rides (tomorrow → later this month) — demo data so the
  //    Today / Tomorrow / This-month calendar is visibly populated ────────
  {
    id:'b9', driver_id:'d2', subscriber_id:'s1',
    status:'assigned', booking_type:'recurring',
    scheduled_for: futureAt(1, 7, 30),
    waypoints:[
      { seq:1, address:'Marina Gate 1, JBR', lat:25.078, lng:55.133, type:'origin'      },
      { seq:2, address:'Gate Village, DIFC', lat:25.211, lng:55.283, type:'destination' },
    ],
    drivers:     { name:'Khalid Rahman',   vehicle_plate:'Dubai B 22222', vehicle_model:'Hyundai Sonata 2023' },
    subscribers: { name:'Fatima Al Zaabi', phone:'+971501234567' },
  },
  {
    id:'b10', driver_id:null, subscriber_id:'s4',
    status:'assigned', booking_type:'recurring',
    scheduled_for: futureAt(1, 9, 0),
    waypoints:[
      { seq:1, address:'Downtown Dubai, Burj Khalifa', lat:25.197, lng:55.274, type:'origin'      },
      { seq:2, address:'DXB Airport Terminal 3',       lat:25.253, lng:55.365, type:'destination' },
    ],
    subscribers: { name:'Omar Rashidi', phone:'+971504567890' },
  },
  {
    id:'b11', driver_id:'d4', subscriber_id:'s7',
    status:'assigned', booking_type:'day_before',
    scheduled_for: futureAt(3, 18, 30),
    waypoints:[
      { seq:1, address:'JBR Walk, Dubai Marina', lat:25.077, lng:55.130, type:'origin'      },
      { seq:2, address:'Marina Mall',             lat:25.075, lng:55.136, type:'destination' },
    ],
    drivers:     { name:'Rashid Nasser',   vehicle_plate:'Dubai D 44444', vehicle_model:'Toyota Camry 2022' },
    subscribers: { name:'Khalid Mansouri', phone:'+971507890123' },
  },
  {
    id:'b12', driver_id:'d1', subscriber_id:'s3',
    status:'assigned', booking_type:'recurring',
    scheduled_for: futureAt(10, 8, 0),
    waypoints:[
      { seq:1, address:'Palm Jumeirah Residences', lat:25.118, lng:55.138, type:'origin'      },
      { seq:2, address:'Dubai Mall, Downtown',      lat:25.197, lng:55.279, type:'destination' },
    ],
    drivers:     { name:'Ahmed Hassan',  vehicle_plate:'Dubai A 11111', vehicle_model:'Toyota Camry 2023' },
    subscribers: { name:'Ahmed Khalidi', phone:'+971503456789' },
  },
  {
    id:'b13', driver_id:'d6', subscriber_id:'s2',
    status:'assigned', booking_type:'recurring',
    scheduled_for: futureAt(21, 17, 0),
    waypoints:[
      { seq:1, address:'JLT Cluster A',            lat:25.069, lng:55.139, type:'origin'      },
      { seq:2, address:'Bay Square, Business Bay', lat:25.185, lng:55.263, type:'destination' },
    ],
    drivers:     { name:'Nasser Al Ameri', vehicle_plate:'Dubai F 66666', vehicle_model:'Honda Accord 2023' },
    subscribers: { name:'Sarah Mitchell',  phone:'+971502345678' },
  },
  // Demo: a "scheduled" trip (new clean styling) and a "cancelled" trip today
  {
    id:'b14', driver_id:'d4', subscriber_id:'s7',
    status:'scheduled', booking_type:'day_before',
    scheduled_for: todayAt(19, 0),
    waypoints:[
      { seq:1, address:'City Walk, Al Wasl',  lat:25.191, lng:55.240, type:'origin'      },
      { seq:2, address:'Dubai Mall, Downtown', lat:25.197, lng:55.279, type:'destination' },
    ],
    drivers:     { name:'Rashid Nasser',   vehicle_plate:'Dubai D 44444', vehicle_model:'Toyota Camry 2022' },
    subscribers: { name:'Khalid Mansouri', phone:'+971507890123' },
  },
  {
    id:'b15', driver_id:null, subscriber_id:'s9',
    status:'cancelled', booking_type:'recurring',
    scheduled_for: todayAt(16, 0),
    waypoints:[
      { seq:1, address:'JLT Cluster A',    lat:25.069, lng:55.139, type:'origin'      },
      { seq:2, address:'Marina Mall',      lat:25.075, lng:55.136, type:'destination' },
    ],
    subscribers: { name:'Omar Al Farsi', phone:'+971509012345' },
  },
]

export const MOCK_CONFLICTS: DriverConflict[] = [
  {
    id:'c1', booking_id:'b5', driver_id:'d5',
    reason:'Car breakdown — Al Khail Road',
    urgency:'urgent_same_day', status:'pending',
    flagged_at: new Date(Date.now() - 25 * 60000).toISOString(),
    drivers: { name:'Hamad Blooshi', vehicle_plate:'Dubai E 55555', vehicle_model:'Nissan Altima 2023' },
    bookings: {
      scheduled_for: todayAt(14, 30),
      waypoints:[
        { seq:1, address:'Bay Square, Business Bay', lat:25.185, lng:55.263, type:'origin'      },
        { seq:2, address:'Gate Village, DIFC',       lat:25.211, lng:55.283, type:'destination' },
      ],
      subscribers: { name:'Layla Hassan' },
    },
  },
  {
    id:'c2', booking_id:'b_tmr1', driver_id:'d2',
    reason:'Family emergency — morning unavailable',
    urgency:'urgent_tomorrow', status:'pending',
    flagged_at: new Date(Date.now() - 3 * 3600000).toISOString(),
    drivers: { name:'Khalid Rahman', vehicle_plate:'Dubai B 22222', vehicle_model:'Hyundai Sonata 2023' },
    bookings: {
      scheduled_for: todayAt(8, 0),
      waypoints:[
        { seq:1, address:'Emaar Beachfront Tower 3', lat:25.082, lng:55.122, type:'origin'      },
        { seq:2, address:'ADCB Business Bay Office', lat:25.185, lng:55.263, type:'destination' },
      ],
      subscribers: { name:'Sarah Mitchell' },
    },
  },
  {
    id:'c3', booking_id:'b_fut1', driver_id:'d7',
    reason:'Medical appointment conflict',
    urgency:'normal', status:'pending',
    flagged_at: new Date(Date.now() - 12 * 3600000).toISOString(),
    drivers: { name:'Omar Badr', vehicle_plate:'Dubai G 77777', vehicle_model:'Kia Optima 2022' },
    bookings: {
      scheduled_for: todayAt(9, 0),
      waypoints:[
        { seq:1, address:'JLT Cluster A', lat:25.069, lng:55.139, type:'origin'      },
        { seq:2, address:'Dubai Mall',    lat:25.197, lng:55.279, type:'destination' },
      ],
      subscribers: { name:'Omar Rashidi' },
    },
  },
]
