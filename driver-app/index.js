// Gozy Driver App — root entry (Build 22).
// The location task must be defined before expo-router loads any screen, and
// before the OS can wake the app headless to deliver a background GPS batch.
import './src/services/location';
import 'expo-router/entry';
