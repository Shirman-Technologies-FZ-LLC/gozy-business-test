import { Tabs } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';

const T = {
  inkSoft: '#1A2F33',
  border:  '#1A3035',
  tealGlow:'#2EA0A8',
  muted:   '#93A6A6',   // brighter inactive — clearer on the dark bar
};

export default function TabsLayout() {
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarStyle: {
          backgroundColor: T.inkSoft,
          borderTopColor: T.border,
          borderTopWidth: 1,
          height: 72,
          paddingBottom: 12,
          paddingTop: 8,
        },
        tabBarActiveTintColor:   T.tealGlow,
        tabBarInactiveTintColor: T.muted,
        tabBarLabelStyle: {
          fontSize: 12,
          fontWeight: '800',
          letterSpacing: 0.3,
        },
      }}
    >
      <Tabs.Screen
        name="today"
        options={{
          title: 'Schedule',
          tabBarIcon: ({ color, size, focused }) => (
            <Ionicons name={focused ? 'calendar' : 'calendar-outline'} size={size ?? 28} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="earnings"
        options={{
          title: 'Earnings',
          tabBarIcon: ({ color, size, focused }) => (
            <Ionicons name={focused ? 'wallet' : 'wallet-outline'} size={size ?? 28} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: 'Profile',
          tabBarIcon: ({ color, size, focused }) => (
            <Ionicons name={focused ? 'person-circle' : 'person-circle-outline'} size={size ?? 30} color={color} />
          ),
        }}
      />
      {/* Hidden routes — reachable by navigation only, not shown in the tab bar.
          Offers opens when a trip-offer push is tapped (kept off the 3-tab bar). */}
      <Tabs.Screen name="offers"       options={{ href: null }} />
      <Tabs.Screen name="ride/[id]"    options={{ href: null }} />
      <Tabs.Screen name="ride-history" options={{ href: null }} />
      <Tabs.Screen name="future-ride"  options={{ href: null }} />
      <Tabs.Screen name="flag-confirm" options={{ href: null }} />
    </Tabs>
  );
}
