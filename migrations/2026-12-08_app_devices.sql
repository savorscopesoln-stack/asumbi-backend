-- Update 31 (apps 1.4.0): notifications on phones and computers.
-- The server also creates this table by itself at start-up (utils/appDevices.js ensureAppDevicesSchema);
-- run this by hand only if the server's database login cannot create tables.
IF OBJECT_ID('AppDevices', 'U') IS NULL
BEGIN
  CREATE TABLE AppDevices (
    id INT IDENTITY(1,1) PRIMARY KEY,
    tokenHash CHAR(64) NOT NULL,          -- SHA-256 of the device token; the token itself is never stored
    userId INT NOT NULL,
    userSource NVARCHAR(30) NOT NULL,     -- Users / Teachers / Students, as Notifications.recipientSource
    role NVARCHAR(30) NULL,
    platform NVARCHAR(16) NOT NULL,       -- android / windows
    label NVARCHAR(80) NULL,
    createdAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    lastSeenAt DATETIME2 NULL,
    revokedAt DATETIME2 NULL
  );
  CREATE UNIQUE INDEX UX_AppDevices_tokenHash ON AppDevices(tokenHash);
  CREATE INDEX IX_AppDevices_user ON AppDevices(userId, userSource, revokedAt);
END
