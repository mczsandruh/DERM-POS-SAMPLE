import { initializeApp } from "https://www.gstatic.com/firebasejs/12.7.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/12.7.0/firebase-auth.js";
import { getFunctions } from "https://www.gstatic.com/firebasejs/12.7.0/firebase-functions.js";
import {
  initializeFirestore,
  persistentLocalCache
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyBweDPjYwUoN4Mj0c7dmhUv7pGfKgW-q9k",
  authDomain: "dermestetikatrial.firebaseapp.com",
  projectId: "dermestetikatrial",
  storageBucket: "dermestetikatrial.firebasestorage.app",
  messagingSenderId: "929450370298",
  appId: "1:929450370298:web:b9f329f00da945eb335543",
  measurementId: "G-L3Q9TZX7S4"
};

export const primaryOwnerEmail = "dermestetika.pos@gmail.com";
export const firebaseApp = initializeApp(firebaseConfig);
export const auth = getAuth(firebaseApp);
export const functions = getFunctions(firebaseApp, "asia-southeast1");
export const db = initializeFirestore(firebaseApp, { localCache: persistentLocalCache() });

export function isPrimaryOwner(user) {
  return Boolean(user && (user.email || "").toLowerCase() === primaryOwnerEmail);
}
