import { initializeApp } from "https://www.gstatic.com/firebasejs/12.7.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/12.7.0/firebase-auth.js";
import {
  initializeFirestore,
  persistentLocalCache
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyAo9iob5_JMr2jPr65PhutHLKbHTOjRrr8",
  authDomain: "derm-pos-sample.firebaseapp.com",
  projectId: "derm-pos-sample",
  storageBucket: "derm-pos-sample.firebasestorage.app",
  messagingSenderId: "1034358673914",
  appId: "1:1034358673914:web:348a1e06bfd0a2c4a79443",
  measurementId: "G-6Q08ZPYKNL"
};

export const primaryOwnerEmail = "dermestetika.pos@gmail.com";
export const firebaseApp = initializeApp(firebaseConfig);
export const auth = getAuth(firebaseApp);
export const db = initializeFirestore(firebaseApp, { localCache: persistentLocalCache() });

export function isPrimaryOwner(user) {
  return Boolean(user && (user.email || "").toLowerCase() === primaryOwnerEmail);
}
