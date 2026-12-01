-- Fotos HEIC (iPhone) del predio 20 convertidas a JPG 2560 px (calidad 82) + miniatura 1024 px.
-- Los HEIC originales se conservan en el almacenamiento (old_path) como respaldo.
begin;
update public.veo_documents set storage_path='20/2d3a1a87-0006-4f4e-b6fc-eb37f96480c9-foto_predio.jpg', original_filename='foto_predio_2.jpg', size_bytes=1205404, thumb_path='thumbs/20/64.jpg' where id=64 and storage_path='20/67551dcd-a9f4-40f1-a703-4d701ee5be6b-foto_predio.heic';
update public.veo_documents set storage_path='20/973291aa-1dca-4874-a93c-63d4acefbe4b-foto_predio.jpg', original_filename='foto_predio_3.jpg', size_bytes=1420629, thumb_path='thumbs/20/65.jpg' where id=65 and storage_path='20/62e91631-b1b6-4830-a3ba-c30d31853566-foto_predio.heic';
update public.veo_documents set storage_path='20/682277eb-ae2f-405f-a82b-26f4ddf715a7-foto_predio.jpg', original_filename='foto_predio_4.jpg', size_bytes=1959652, thumb_path='thumbs/20/66.jpg' where id=66 and storage_path='20/8254798d-cb53-4969-894d-15485755bbe7-foto_predio.heic';
update public.veo_documents set storage_path='20/5dc4b29c-2570-406a-bc9b-ba97e134a0ba-foto_predio.jpg', original_filename='foto_predio_5.jpg', size_bytes=1835287, thumb_path='thumbs/20/67.jpg' where id=67 and storage_path='20/576a4a49-8a0e-4e8b-8ba4-1bca3abbd7e3-foto_predio.heic';
update public.veo_documents set storage_path='20/56fc4f2e-9e41-4761-a7f0-1afe6c3b314d-foto_predio.jpg', original_filename='foto_predio_6.jpg', size_bytes=1032076, thumb_path='thumbs/20/68.jpg' where id=68 and storage_path='20/80fd6420-4594-4989-9920-9c6f9b065299-foto_predio.heic';
update public.veo_documents set storage_path='20/0e3485ed-6129-44a3-820e-9ce9bcfc3686-foto_predio.jpg', original_filename='foto_predio_7.jpg', size_bytes=1188128, thumb_path='thumbs/20/69.jpg' where id=69 and storage_path='20/8823ae3d-bc7a-4ff4-a259-242704c8183b-foto_predio.heic';
update public.veo_documents set storage_path='20/65de33f0-4d77-4f18-80a8-57aa6ca722cf-foto_predio.jpg', original_filename='foto_predio_8.jpg', size_bytes=1930857, thumb_path='thumbs/20/70.jpg' where id=70 and storage_path='20/9f1b3c78-6d63-4a20-88e2-35ce1917e018-foto_predio.heic';
commit;

-- REVERSIÓN
begin;
-- update public.veo_documents set storage_path='20/67551dcd-a9f4-40f1-a703-4d701ee5be6b-foto_predio.heic', original_filename='foto_predio_2.heic', size_bytes=3213565, thumb_path=null where id=64;
-- update public.veo_documents set storage_path='20/62e91631-b1b6-4830-a3ba-c30d31853566-foto_predio.heic', original_filename='foto_predio_3.heic', size_bytes=3138362, thumb_path=null where id=65;
-- update public.veo_documents set storage_path='20/8254798d-cb53-4969-894d-15485755bbe7-foto_predio.heic', original_filename='foto_predio_4.heic', size_bytes=3606375, thumb_path=null where id=66;
-- update public.veo_documents set storage_path='20/576a4a49-8a0e-4e8b-8ba4-1bca3abbd7e3-foto_predio.heic', original_filename='foto_predio_5.heic', size_bytes=3919345, thumb_path=null where id=67;
-- update public.veo_documents set storage_path='20/80fd6420-4594-4989-9920-9c6f9b065299-foto_predio.heic', original_filename='foto_predio_6.heic', size_bytes=1468936, thumb_path=null where id=68;
-- update public.veo_documents set storage_path='20/8823ae3d-bc7a-4ff4-a259-242704c8183b-foto_predio.heic', original_filename='foto_predio_7.heic', size_bytes=1598376, thumb_path=null where id=69;
-- update public.veo_documents set storage_path='20/9f1b3c78-6d63-4a20-88e2-35ce1917e018-foto_predio.heic', original_filename='foto_predio_8.heic', size_bytes=4086325, thumb_path=null where id=70;
-- commit;
