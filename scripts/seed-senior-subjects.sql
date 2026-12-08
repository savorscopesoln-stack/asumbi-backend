/* Senior School subjects (update 41): the 39 KICD Senior School subjects (Grades 10 to 12).
   Run once on a senior school's database (SSMS or Azure Data Studio) to fill its subject list.
   Safe to re-run: a subject that already exists (same name) is skipped, so nothing is duplicated.
   The names match the KICD designs in the curriculum library, so Professional Documents links each
   teacher's subject to its design automatically. Delete the lines for subjects your school does not offer.
   Pathway shown for reference (not stored). */
SET NOCOUNT ON;
DECLARE @want TABLE (name NVARCHAR(160), pathway NVARCHAR(60), seq INT IDENTITY(1,1));
INSERT INTO @want (name, pathway) VALUES
  (N'Community Service Learning', N'Core'),
  (N'Core Mathematics', N'Core'),
  (N'English', N'Core'),
  (N'Essential Mathematics', N'Core'),
  (N'Kiswahili', N'Core'),
  (N'Agriculture', N'STEM'),
  (N'Aviation', N'STEM'),
  (N'Biology', N'STEM'),
  (N'Building Construction', N'STEM'),
  (N'Chemistry', N'STEM'),
  (N'Computer Studies', N'STEM'),
  (N'Electricity', N'STEM'),
  (N'General Science', N'STEM'),
  (N'Home Science', N'STEM'),
  (N'Marine and Fisheries Technology', N'STEM'),
  (N'Media Technology', N'STEM'),
  (N'Metalwork', N'STEM'),
  (N'Physics', N'STEM'),
  (N'Power Mechanics', N'STEM'),
  (N'Woodwork', N'STEM'),
  (N'Arabic', N'Social Sciences'),
  (N'Business Studies', N'Social Sciences'),
  (N'Christian Religious Education', N'Social Sciences'),
  (N'Fasihi ya Kiswahili', N'Social Sciences'),
  (N'French', N'Social Sciences'),
  (N'Geography', N'Social Sciences'),
  (N'German', N'Social Sciences'),
  (N'Hindu Religious Education', N'Social Sciences'),
  (N'History and Citizenship', N'Social Sciences'),
  (N'Indigenous Languages', N'Social Sciences'),
  (N'Islamic Religious Education', N'Social Sciences'),
  (N'Literature in English', N'Social Sciences'),
  (N'Mandarin Chinese', N'Social Sciences'),
  (N'Fine Arts', N'Arts & Sports Science'),
  (N'Music and Dance', N'Arts & Sports Science'),
  (N'Sports and Recreation', N'Arts & Sports Science'),
  (N'Theatre and Film', N'Arts & Sports Science'),
  (N'ICT Skills', N'All learners'),
  (N'Physical Education', N'All learners');

IF COLUMNPROPERTY(OBJECT_ID('Subjects'), 'id', 'IsIdentity') = 1
  INSERT INTO Subjects (name)
  SELECT w.name FROM @want w
  WHERE NOT EXISTS (SELECT 1 FROM Subjects s WHERE LTRIM(RTRIM(s.name)) = w.name)
  ORDER BY w.seq;
ELSE
BEGIN
  DECLARE @base INT = (SELECT ISNULL(MAX(id), 0) FROM Subjects);
  INSERT INTO Subjects (id, name)
  SELECT @base + ROW_NUMBER() OVER (ORDER BY w.seq), w.name FROM @want w
  WHERE NOT EXISTS (SELECT 1 FROM Subjects s WHERE LTRIM(RTRIM(s.name)) = w.name);
END

SELECT COUNT(*) AS subjects_now FROM Subjects;
