export class StudioPackNotLinkedError extends Error {
 constructor() {
  super("studio pack is not linked; link a pack before starting the studio");
  this.name = "StudioPackNotLinkedError";
 }
}
